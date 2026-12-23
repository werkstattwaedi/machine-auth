// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Runs a query over one collection (ADR-0055). It decides what may be asked;
 * `render.ts` decides what may be seen.
 *
 * Filters and sorting only work on fields that are shown, plus equality by
 * handle on ids: a filter on a hidden field would answer guesses about it.
 */

import * as logger from "firebase-functions/logger";
import {
  DocumentReference,
  FieldPath,
  Filter,
  Timestamp,
  getFirestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import { fromZonedTime } from "date-fns-tz";
import { getWorkshopTimezone } from "../../util/workshop_timezone";
import type { Touched } from "../capabilities";
import { ToolInputError } from "./errors";
import {
  COLLECTIONS,
  hasOwn,
  ruleAt,
  type CollectionName,
  type CollectionSpec,
  type FieldData,
  type FieldRule,
} from "./fields";
import type { HandleCodec } from "./handles";

export const MAX_ROWS = 200;
export const DEFAULT_ROWS = 50;

export const FILTER_OPS = [
  "==",
  "in",
  "contains",
  "<",
  "<=",
  ">",
  ">=",
  "empty",
  "not_empty",
] as const;
export type FilterOp = (typeof FILTER_OPS)[number];
type FilterValue = string | number | boolean;

export interface FilterSpec {
  field: string;
  op: FilterOp;
  value?: FilterValue | FilterValue[];
}

/** A query as Claude writes it and as it is stored; records are handles. */
export interface QuerySpec {
  collection: CollectionName;
  /** For a subcollection: the handle of the record it belongs to. */
  parent?: string;
  filters?: FilterSpec[];
  sort?: { field: string; direction?: "asc" | "desc" };
  limit?: number;
  fields?: string[];
}

interface Clause {
  field: string;
  op: FilterOp;
  /** As Firestore stores it; always a list. */
  wanted: unknown[];
  rule: FieldRule | "id";
}

export interface PreparedQuery {
  name: CollectionName;
  spec: CollectionSpec;
  source: Query;
  clauses: Clause[];
  sort: { field: string; rule: FieldRule; direction: "asc" | "desc" } | null;
  limit: number;
  /** Null = the usual fields, "*" = all we list. */
  fields: string[] | "*" | null;
  touched: Touched[];
}

export interface QueryResult {
  docs: QueryDocumentSnapshot[];
  /** There are more matches than the limit let through. */
  more: boolean;
  /** Not every document was looked at: counts and sums may fall short. */
  incomplete: boolean;
  /** The last document looked at, match or not. */
  lastRead: QueryDocumentSnapshot | null;
}

const RANGE_OPS: readonly FilterOp[] = ["<", "<=", ">", ">="];
const MAX_IN = 30;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Firestore refuses dates far outside this, and none of ours are. */
const YEARS = { from: 1900, to: 2100 };

/** A date without a zone is meant as the workshop's clock shows it. */
function parseDate(value: unknown): Timestamp | null {
  const match =
    typeof value === "string" &&
    /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
  if (!match) return null;
  const at = match[3]
    ? new Date(value)
    : fromZonedTime(match[2] ? value : `${value}T00:00:00`, getWorkshopTimezone());
  const year = at.getUTCFullYear();
  // Also false for an invalid date, whose year is NaN.
  return year >= YEARS.from && year <= YEARS.to ? Timestamp.fromDate(at) : null;
}

/** When the day after this one starts, or null for a day like 2026-02-31. */
function nextDay(day: string): Timestamp | null {
  const at = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day) return null;
  // By the calendar: a day is 23 or 25 hours long twice a year.
  at.setUTCDate(at.getUTCDate() + 1);
  return parseDate(at.toISOString().slice(0, 10));
}

/**
 * A date without a time is the whole day, as people mean it: "until
 * 2026-03-31" includes that day. Midnight would leave it out unnoticed.
 */
function wholeDay(clause: Clause, day: string): Clause[] {
  const end = nextDay(day);
  if (!end) throw new ToolInputError("A filter value is not a date that exists or can be used.");
  const next = (op: FilterOp): Clause => ({ ...clause, op, wanted: [end] });
  switch (clause.op) {
    case "<":
    case ">=":
      return [clause];
    case "<=":
      return [next("<")];
    case ">":
      return [next(">=")];
    case "==":
      return [{ ...clause, op: ">=" }, next("<")];
    default:
      throw new ToolInputError('For days use a range (">=" and "<=") instead of a list.');
  }
}

function toRef(value: unknown, to: CollectionName, codec: HandleCodec): DocumentReference {
  const opened = typeof value === "string" ? codec.open(value) : null;
  if (opened?.type !== "record" || opened.collection !== to) {
    throw new ToolInputError(
      `This needs the handle of a record in ${to}, copied whole from a result of this session. ` +
        "Handles cannot be made up, and names or plain ids do not work. To ask about someone by " +
        "name use ask_for_person."
    );
  }
  return getFirestore().doc(opened.path);
}

function toStored(
  value: unknown,
  rule: FieldRule | "id",
  collection: CollectionName,
  codec: HandleCodec
) {
  if (rule === "id") return toRef(value, collection, codec);
  if (rule.kind === "ref") return toRef(value, rule.to, codec);
  if (rule.kind === "id") return toRef(value, rule.to, codec).id;
  if (rule.kind !== "value" && rule.kind !== "derived") {
    throw new ToolInputError("This field has several parts: filter by one of them, a.b.");
  }
  const expected = {
    text: "string",
    number: "number",
    flag: "boolean",
    date: "string",
  }[rule.type];
  const stored = rule.type === "date" ? parseDate(value) : value;
  if (typeof value !== expected || stored === null) {
    throw new ToolInputError(
      `A filter value has the wrong type: this field takes a ${
        rule.type === "date"
          ? `date such as 2026-03-01 or 2026-03-01T14:00, from ${YEARS.from} to ${YEARS.to}`
          : expected
      }.`
    );
  }
  if (rule.values && !hasOwn(rule.values, stored as string)) {
    // Any other value is shown encrypted, so it must not be guessed here.
    throw new ToolInputError(`This field is one of: ${Object.keys(rule.values).join(", ")}.`);
  }
  return stored;
}

const isList = (rule: FieldRule | "id") => rule !== "id" && "list" in rule && rule.list === true;

function shownRule(spec: CollectionSpec, field: string, use: string): FieldRule {
  const rule = ruleAt(spec, field);
  if (rule === "list" || !rule || rule.kind === "hidden" || rule.kind === "synthetic") {
    throw new ToolInputError(
      `Cannot ${use} by this field: it is hidden, unknown or part of a list. ` +
        "describe_data lists the fields that work."
    );
  }
  return rule;
}

function toClauses(collection: CollectionName, filter: FilterSpec, codec: HandleCodec): Clause[] {
  const { field, op } = filter;
  const rule = field === "id" ? "id" : shownRule(COLLECTIONS[collection], field, "filter");
  if (op === "empty" || op === "not_empty") return [{ field, op, rule, wanted: [] }];

  const values = Array.isArray(filter.value) ? filter.value : [filter.value];
  if (op === "in" ? values.length === 0 || values.length > MAX_IN : values.length !== 1) {
    throw new ToolInputError(`Only "in" takes a list, of 1 to ${MAX_IN} values.`);
  }
  if (isList(rule) !== (op === "contains")) {
    throw new ToolInputError('Use "contains" for a field that is a list, and only there.');
  }
  const wanted = values.map((v) => toStored(v, rule, collection, codec));
  if (
    RANGE_OPS.includes(op) &&
    !(wanted[0] instanceof Timestamp || typeof wanted[0] === "number")
  ) {
    throw new ToolInputError("Larger and smaller only work for numbers and dates.");
  }
  const clause: Clause = { field, op, rule, wanted };
  const day =
    wanted[0] instanceof Timestamp && values.find((v) => typeof v === "string" && DAY.test(v));
  return day ? wholeDay(clause, day as string) : [clause];
}

function checkFields(spec: CollectionSpec, fields: string[] | undefined): PreparedQuery["fields"] {
  if (!fields || fields.length === 0) return null;
  if (fields.includes("*")) return "*";
  const wanted = [...new Set(fields.filter((f) => f !== "id"))];
  if (!wanted.every((f) => typeof ruleAt(spec, f) === "object")) {
    throw new ToolInputError(
      "`fields` has an unknown field, or a part of a list, which only comes as a whole; see " +
        "describe_data."
    );
  }
  return wanted;
}

/** The blank a person fills in: one field that points at people. */
export interface FilledBlank {
  field: string;
  person: DocumentReference;
}

/** Checks a query and turns its handles into references. Reads nothing. */
export function prepareQuery(
  query: QuerySpec,
  codec: HandleCodec,
  blank?: FilledBlank
): PreparedQuery {
  const { collection } = query;
  // A stored query can name one that a later deploy took away.
  if (!hasOwn(COLLECTIONS, collection)) throw new ToolInputError("Unknown collection.");
  const spec = COLLECTIONS[collection];

  let source: Query;
  const touched: Touched[] = [];
  const [above, below] = collection.split("/");
  if (below) {
    const parent = toRef(query.parent, above as CollectionName, codec);
    source = parent.collection(below);
    touched.push({ collection: above, ids: [parent.id] });
  } else {
    if (query.parent !== undefined) {
      throw new ToolInputError("`parent` only goes with a collection inside another one.");
    }
    source = getFirestore().collection(collection);
  }

  const clauses = (query.filters ?? []).flatMap((f) => toClauses(collection, f, codec));
  if (below) {
    const inside = `${above}/${touched[0].ids[0]}/${below}`;
    const elsewhere = (ref: unknown) => (ref as DocumentReference).parent.path !== inside;
    if (clauses.some((c) => c.rule === "id" && c.wanted.some(elsewhere))) {
      throw new ToolInputError("A filter names a record of another `parent`.");
    }
  }
  if (blank) {
    const rule = blank.field === "id" ? "id" : ruleAt(spec, blank.field);
    const pointsAtPerson =
      rule === "id"
        ? collection === "users"
        : typeof rule === "object" &&
          (rule.kind === "ref" || rule.kind === "id") &&
          rule.to === "users";
    if (!rule || rule === "list" || !pointsAtPerson) {
      throw new ToolInputError("`person_field` must be a field that points at a person.");
    }
    clauses.push({
      field: blank.field,
      op: isList(rule) ? "contains" : "==",
      rule,
      wanted: [rule !== "id" && rule.kind === "id" ? blank.person.id : blank.person],
    });
  }

  if (!below) {
    const byId = clauses.filter((c) => c.rule === "id" && (c.op === "==" || c.op === "in"));
    touched.push({
      collection,
      ids:
        byId.length > 0
          ? byId.flatMap((c) => c.wanted.map((w) => (w as DocumentReference).id))
          : "any",
    });
  }

  let sort: PreparedQuery["sort"] = null;
  if (query.sort) {
    const { field, direction = "asc" } = query.sort;
    const rule = shownRule(spec, field, "sort");
    // Sorting by a reference would tell which id is larger.
    if ((rule.kind !== "value" && rule.kind !== "derived") || isList(rule)) {
      throw new ToolInputError("Sorting only works by a single shown value.");
    }
    sort = { field, rule, direction };
  }

  return {
    name: collection,
    spec,
    source,
    clauses,
    sort,
    limit: Math.min(Math.max(1, Math.floor(query.limit ?? DEFAULT_ROWS)), MAX_ROWS),
    fields: checkFields(spec, query.fields),
    touched,
  };
}

// --- Evaluating in memory ---------------------------------------------------

/** The stored value at a dotted path that goes through maps only. */
export function storedAt(data: FieldData, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (at, key) =>
        at !== null && typeof at === "object" && hasOwn(at, key)
          ? (at as FieldData)[key]
          : undefined,
      data
    );
}

function valueOf(doc: QueryDocumentSnapshot, field: string, rule: FieldRule | "id", nowMs: number) {
  if (rule === "id") return doc.ref;
  if (rule.kind === "derived") return rule.compute(doc.data(), nowMs);
  return storedAt(doc.data(), field);
}

/** A number or string that compares like the value; null if it has none. */
function comparable(value: unknown): number | string | null {
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof DocumentReference) return value.path;
  if (typeof value === "boolean") return value ? 1 : 0;
  return typeof value === "number" || typeof value === "string" ? value : null;
}

function same(a: unknown, b: unknown): boolean {
  const x = comparable(a);
  return x !== null && typeof a === typeof b && x === comparable(b);
}

/** A Firestore map, as opposed to a Timestamp, a reference or a list. */
export function isPlainMap(value: unknown): value is FieldData {
  return (
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

export function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0) ||
    (isPlainMap(value) && Object.keys(value).length === 0)
  );
}

function matches(clause: Clause, doc: QueryDocumentSnapshot, nowMs: number): boolean {
  const value = valueOf(doc, clause.field, clause.rule, nowMs);
  const [first] = clause.wanted;
  switch (clause.op) {
    case "empty":
      return isEmpty(value);
    case "not_empty":
      return !isEmpty(value);
    case "contains":
      return Array.isArray(value) && value.some((v) => same(v, first));
    case "==":
    case "in":
      return clause.wanted.some((w) => same(value, w));
    default: {
      const [a, b] = [comparable(value), comparable(first)];
      if (a === null || b === null || typeof a !== typeof b) return false;
      if (clause.op === "<") return a < b;
      if (clause.op === "<=") return a <= b;
      return clause.op === ">" ? a > b : a >= b;
    }
  }
}

// --- Reading ----------------------------------------------------------------

/** What Firestore itself does; everything is checked again in memory. */
interface Plan {
  query: Query;
  /** Firestore's answer needs no further filtering, or none but sorting. */
  exact: boolean;
  sorted: boolean;
  /** Can fail for lack of a composite index. */
  mayNeedIndex: boolean;
}

function planFor(q: PreparedQuery, clauses: Clause[], withSort: boolean, nowMs: number): Plan {
  let query = q.source;
  let applied = 0;
  let conditions = 0;
  let rangeField: string | null = null;
  let hasContains = false;
  let hasIn = false;
  // Lists multiply, and Firestore takes 30 alternatives in all.
  const hasList = clauses.some(
    (c) => c.op === "in" && (c.rule === "id" || c.rule.kind !== "derived")
  );

  const range = (field: string) => {
    if (rangeField !== null && rangeField !== field) return false;
    rangeField = field;
    return true;
  };
  for (const { field, op, rule, wanted } of clauses) {
    if (op === "empty" || op === "not_empty") continue;
    if (rule !== "id" && rule.kind === "derived") {
      if (op !== "==" && op !== "in") continue;
      for (const extra of rule.narrow?.(wanted, nowMs) ?? []) {
        if (extra.op === "<" && !range(extra.path)) continue;
        if (extra.op === "in or null" && hasList) continue;
        query =
          extra.op === "in or null"
            ? query.where(
                Filter.or(
                  Filter.where(extra.path, "==", null),
                  Filter.where(extra.path, "in", extra.value)
                )
              )
            : query.where(extra.path, extra.op, extra.value);
        conditions++;
      }
      continue;
    }
    if (op === "contains") {
      if (hasContains) continue;
      hasContains = true;
      query = query.where(field, "array-contains", wanted[0]);
    } else if (op === "in") {
      if (hasIn) continue;
      hasIn = true;
      query = query.where(rule === "id" ? FieldPath.documentId() : field, "in", wanted);
    } else if (op === "==") {
      query = query.where(rule === "id" ? FieldPath.documentId() : field, "==", wanted[0]);
    } else {
      if (!range(field)) continue;
      query = query.where(field, op, wanted[0]);
    }
    applied++;
    conditions++;
  }

  const canSort =
    withSort &&
    q.sort !== null &&
    q.sort.rule.kind === "value" &&
    (rangeField === null || rangeField === q.sort.field);
  if (canSort) {
    query = query.orderBy(q.sort!.field, q.sort!.direction);
    conditions++;
  }
  return {
    query,
    exact: applied === q.clauses.length,
    sorted: q.sort === null || canSort,
    mayNeedIndex: conditions > 1,
  };
}

/**
 * By the records a query names. Firestore refuses an id together with a
 * range or an order on another field, and these few are quickly checked here.
 */
function planByIds(q: PreparedQuery, nowMs: number): Plan | null {
  const byIds = q.clauses.find((c) => c.rule === "id" && (c.op === "==" || c.op === "in"));
  return byIds ? planFor(q, [byIds], false, nowMs) : null;
}

/**
 * The same query with so few conditions that the automatic indexes serve
 * it: by one record if it names one, which leaves little to read, else in
 * the wanted order, so that the first matches are the right ones.
 */
function planWithoutIndex(q: PreparedQuery, nowMs: number): Plan {
  const byRecord = q.clauses.find((c) => c.op === "==" && c.rule !== "id" && c.rule.kind === "ref");
  if (byRecord) return planFor(q, [byRecord], false, nowMs);
  const sortField = q.sort?.rule.kind === "value" ? q.sort.field : null;
  const ranges = q.clauses.filter((c) => RANGE_OPS.includes(c.op));
  const field = sortField ?? ranges[0]?.field;
  if (field)
    return planFor(
      q,
      ranges.filter((c) => c.field === field),
      true,
      nowMs
    );
  return planFor(
    q,
    q.clauses.filter((c) => c.op === "==" || c.op === "contains").slice(0, 1),
    false,
    nowMs
  );
}

const PAGE = 250;

export interface RunOptions {
  /** Ignore the row limit and return every match, up to the read limit. */
  all?: boolean;
  readLimit?: number;
  /** A condition only our own code uses. */
  where?: (data: FieldData) => boolean;
  nowMs?: number;
  /**
   * Skip the attempt that may need a composite index. For our own queries
   * that are known to have none, and for tests: the emulator never misses one.
   */
  withoutIndex?: boolean;
}

async function execute(
  q: PreparedQuery,
  plan: Plan,
  options: RunOptions,
  nowMs: number
): Promise<QueryResult> {
  const readLimit = options.readLimit ?? q.spec.readLimit;
  const enough = options.all || !plan.sorted ? Infinity : q.limit + 1;
  const page = plan.exact && !options.where && enough !== Infinity ? enough : PAGE;

  const found: QueryDocumentSnapshot[] = [];
  let read = 0;
  let incomplete = false;
  let last: QueryDocumentSnapshot | null = null;
  while (found.length < enough) {
    // One past the limit, to know whether anything was left out.
    const size = Math.min(page, readLimit + 1 - read);
    const from: Query = last ? plan.query.startAfter(last) : plan.query;
    const snap = await from.limit(size).get();
    for (const doc of snap.docs) {
      if (++read > readLimit) {
        incomplete = true;
        break;
      }
      last = doc;
      if (q.clauses.every((c) => matches(c, doc, nowMs)) && (options.where?.(doc.data()) ?? true)) {
        found.push(doc);
      }
    }
    if (incomplete || snap.size < size) break;
  }

  if (!plan.sorted) sortInMemory(q, found, nowMs);
  if (options.all) return { docs: found, more: false, incomplete, lastRead: last };
  const more = found.length > q.limit;
  return { docs: found.slice(0, q.limit), more, incomplete, lastRead: last };
}

/** Like Firestore: a document without the field is left out, null is first. */
function sortInMemory(q: PreparedQuery, docs: QueryDocumentSnapshot[], nowMs: number): void {
  const { field, rule, direction } = q.sort!;
  const keyed = docs
    .map((doc) => ({ doc, value: valueOf(doc, field, rule, nowMs) }))
    .filter(({ value }) => value !== undefined)
    .map(({ doc, value }) => ({ doc, key: comparable(value) }));
  const sign = direction === "desc" ? -1 : 1;
  keyed.sort((a, b) => {
    if (a.key === b.key) return 0;
    if (a.key === null) return -sign;
    if (b.key === null) return sign;
    return a.key < b.key ? -sign : sign;
  });
  docs.splice(0, docs.length, ...keyed.map(({ doc }) => doc));
}

/**
 * gRPC FAILED_PRECONDITION: this combination has no composite index, and
 * INVALID_ARGUMENT: Firestore does not take such a combination at all.
 */
const NOT_SERVED: readonly unknown[] = [9, 3];

export async function runQuery(q: PreparedQuery, options: RunOptions = {}): Promise<QueryResult> {
  const nowMs = options.nowMs ?? Date.now();
  const byIds = planByIds(q, nowMs);
  if (byIds) return execute(q, byIds, options, nowMs);
  if (options.withoutIndex) return execute(q, planWithoutIndex(q, nowMs), options, nowMs);
  const plan = planFor(q, q.clauses, true, nowMs);
  try {
    return await execute(q, plan, options, nowMs);
  } catch (err) {
    const { code } = err as { code?: unknown };
    if (!plan.mayNeedIndex || !NOT_SERVED.includes(code)) throw err;
    // Claude combines conditions freely, so not every index can exist. The
    // fields say which one to add if this turns up often.
    logger.warn("MCP query without an index", {
      code,
      collection: q.name,
      fields: q.clauses.map((c) => `${c.field} ${c.op}`),
      sort: q.sort && `${q.sort.field} ${q.sort.direction}`,
    });
    return execute(q, planWithoutIndex(q, nowMs), options, nowMs);
  }
}
