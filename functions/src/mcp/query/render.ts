// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Turns documents into what may be shown (ADR-0055): approved fields as they
 * are, a handle for everything else. Our own pages take the same output and
 * then replace the handles with the current values, so both sides see the
 * same result and there is one gate only.
 */

import {
  DocumentReference,
  Timestamp,
  getFirestore,
  type DocumentSnapshot,
} from "firebase-admin/firestore";
import type {
  McpPageCell,
  McpPageColumn,
  McpPageTable,
  McpTable,
  McpTextPart,
} from "@oww/shared";
import { formatWorkshopDateTime } from "../../util/workshop_timezone";
import type { Capability, Touched } from "../capabilities";
import {
  hasOwn,
  ruleAt,
  specOfHandle,
  specOfPath,
  type CollectionSpec,
  type FieldData,
  type FieldRule,
} from "./fields";
import { findHandles, type HandleCodec, type HandleTarget } from "./handles";
import { isEmpty, isPlainMap, type FilterSpec, type PreparedQuery, type QuerySpec } from "./read";

/** "claude": plain JSON. "page": German text, handles still in it. */
type Style = "claude" | "page";

interface Encoder {
  codec: HandleCodec;
  style: Style;
  nowMs: number;
}

/** Where a value sits, so that a handle can point back to it. */
interface Place {
  path: string;
  field: string[];
}

const SCALAR = {
  text: "string",
  number: "number",
  flag: "boolean",
} as const;

const isoDate = (at: Timestamp) => formatWorkshopDateTime(at.toDate(), "yyyy-MM-dd'T'HH:mm:ssXXX");

function formatScalar(value: unknown, rule: FieldRule, style: Style): unknown {
  if (value instanceof Timestamp) {
    return style === "page"
      ? formatWorkshopDateTime(value.toDate(), "dd.MM.yyyy HH:mm")
      : isoDate(value);
  }
  if (style === "claude") return value;
  if (typeof value === "boolean") return value ? "ja" : "nein";
  if (typeof value === "number") return rule.money ? value.toFixed(2) : formatNumber(value);
  const values = "values" in rule ? rule.values : undefined;
  return values?.[value as string] ?? value;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/** The value if it has exactly the approved form, else undefined. */
function approvedScalar(value: unknown, rule: FieldRule): unknown {
  if (rule.kind !== "value" && rule.kind !== "derived") return undefined;
  if (rule.type === "date") return value instanceof Timestamp ? value : undefined;
  if (typeof value !== SCALAR[rule.type]) return undefined;
  if (rule.values && !hasOwn(rule.values, value as string)) return undefined;
  return value;
}

function encodeOne(e: Encoder, value: unknown, rule: FieldRule | undefined, at: Place): unknown {
  if (isEmpty(value)) return null;
  if (value instanceof DocumentReference) {
    return e.codec.record(value.path) ?? e.codec.value(at.path, at.field);
  }
  if (rule?.kind === "map" && isPlainMap(value)) return encodeMap(e, value, rule.fields, at);
  if (rule?.kind === "id" && typeof value === "string" && !value.includes("/")) {
    const id = e.codec.record(`${specOfHandle(rule.to).collection}/${value}`);
    if (id) return id;
  }
  const shown = rule && approvedScalar(value, rule);
  return shown === undefined
    ? e.codec.value(at.path, at.field)
    : formatScalar(shown, rule!, e.style);
}

/**
 * A map with a rule is one our code writes with fixed keys, so its keys may
 * be shown. A map without one is a single handle: its keys can be ids.
 */
function encodeMap(
  e: Encoder,
  map: FieldData,
  fields: Readonly<Record<string, FieldRule>>,
  at: Place
): FieldData {
  return Object.fromEntries(
    Object.entries(map).map(([key, value]) => {
      const rule = hasOwn(fields, key) ? fields[key] : undefined;
      const name = e.style === "page" ? (rule?.label ?? HIDDEN_LABELS[key] ?? key) : key;
      return [name, encode(e, value, rule, { ...at, field: [...at.field, key] })];
    })
  );
}

function encodeDerived(
  e: Encoder,
  data: FieldData,
  rule: Extract<FieldRule, { kind: "derived" }>
): unknown {
  const value = approvedScalar(rule.compute(data, e.nowMs), rule);
  return value === undefined ? null : formatScalar(value, rule, e.style);
}

/** The computed fields of one entry of an `idMap`. */
function derivedIn(
  e: Encoder,
  entry: FieldData,
  fields: Readonly<Record<string, FieldRule>>
): FieldData {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, rule]) =>
      rule.kind === "derived"
        ? [[e.style === "page" ? rule.label : key, encodeDerived(e, entry, rule)]]
        : []
    )
  );
}

function encode(e: Encoder, value: unknown, rule: FieldRule | undefined, at: Place): unknown {
  if (isEmpty(value)) return null;
  if (rule?.kind === "idMap") {
    // Accounts from before #843 hold a list of references instead.
    if (Array.isArray(value)) {
      return value.map((v, i) =>
        encodeOne(e, v, undefined, { ...at, field: [...at.field, `${i}`] })
      );
    }
    if (!isPlainMap(value)) return encodeOne(e, value, undefined, at);
    return Object.entries(value).map(([id, entry]) => {
      const place = { ...at, field: [...at.field, id] };
      const handle =
        e.codec.record(`${specOfHandle(rule.to).collection}/${id}`) ??
        e.codec.value(place.path, place.field);
      const rest = isPlainMap(entry)
        ? { ...encodeMap(e, entry, rule.fields, place), ...derivedIn(e, entry, rule.fields) }
        : {};
      return {
        [e.style === "page" ? specOfHandle(rule.to).label : "id"]: handle,
        ...rest,
      };
    });
  }
  const list = rule && "list" in rule && rule.list;
  if (list && Array.isArray(value)) {
    return value.map((v, i) => encodeOne(e, v, rule, { ...at, field: [...at.field, `${i}`] }));
  }
  return encodeOne(e, value, list ? undefined : rule, at);
}

function encodeField(
  e: Encoder,
  spec: CollectionSpec,
  doc: DocumentSnapshot,
  field: string
): unknown {
  const data = doc.data() ?? {};
  if (field === "id") {
    const id = e.codec.record(doc.ref.path);
    if (!id) throw new Error("Document is in no queryable collection");
    return id;
  }
  const rule = ruleAt(spec, field);
  if (typeof rule === "object" && rule.kind === "derived") {
    return encodeDerived(e, data, rule);
  }
  // Walks as far as maps go; a list or value on the way is shown as itself.
  let value: unknown = data;
  const walked: string[] = [];
  for (const key of field.split(".")) {
    if (!isPlainMap(value)) break;
    value = hasOwn(value, key) ? value[key] : undefined;
    walked.push(key);
  }
  const reached = ruleAt(spec, walked.join("."));
  return encode(e, value, reached === "list" ? undefined : reached, {
    path: doc.ref.path,
    field: walked,
  });
}

// --- Results ----------------------------------------------------------------

export interface Column {
  field: string;
  label: string;
  align?: "right";
}

export function columnsOf(q: PreparedQuery, docs: readonly DocumentSnapshot[]): Column[] {
  const listed = Object.entries(q.spec.fields);
  let fields: string[];
  if (q.fields === "*") {
    const stored = new Set(docs.flatMap((doc) => Object.keys(doc.data() ?? {})));
    fields = [...new Set([...listed.map(([name]) => name), ...stored])];
  } else {
    fields = q.fields ?? listed.filter(([, rule]) => !rule.extra).map(([name]) => name);
  }
  return ["id", ...fields].map((field) => {
    const rule = field === "id" ? undefined : ruleAt(q.spec, field);
    const known = typeof rule === "object" ? rule : undefined;
    const numeric = known && "type" in known && known.type === "number" && !("list" in known);
    return {
      field,
      label: known?.label ?? HIDDEN_LABELS[field] ?? field,
      ...(numeric ? { align: "right" as const } : {}),
    };
  });
}

/** Column titles for the hidden fields our pages are most often asked for. */
const HIDDEN_LABELS: Readonly<Record<string, string>> = {
  id: "Eintrag",
  name: "Name",
  firstName: "Vorname",
  lastName: "Nachname",
  email: "E-Mail",
  phone: "Telefon",
  billingAddress: "Rechnungsadresse",
  notes: "Notiz",
  message: "Meldung",
  reporterName: "Gemeldet von",
  description: "Bezeichnung",
  cancellationReason: "Stornogrund",
  correctionReason: "Korrekturgrund",
};

/** Rows for Claude: one array per document, in the order of the columns. */
export function rowsForClaude(
  q: PreparedQuery,
  docs: readonly DocumentSnapshot[],
  columns: readonly Column[],
  codec: HandleCodec,
  nowMs = Date.now()
): unknown[][] {
  const e: Encoder = { codec, style: "claude", nowMs };
  return docs.map((doc) => columns.map((c) => encodeField(e, q.spec, doc, c.field)));
}

/** One line of German text for a value that may have several parts. */
function toText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value))
    return value
      .map(toText)
      .filter(Boolean)
      .join(isNested(value) ? "; " : ", ");
  if (typeof value === "object") {
    return Object.entries(value)
      .map(([label, part]) => [label, toText(part)])
      .filter(([, part]) => part !== "")
      .map(([label, part]) => `${label}: ${part}`)
      .join(", ");
  }
  return String(value);
}
const isNested = (list: unknown[]) => list.some((v) => typeof v === "object" && v !== null);

/** The same rows with real values, for our own page. */
export async function tableForPage(
  q: PreparedQuery,
  docs: readonly DocumentSnapshot[],
  codec: HandleCodec,
  check: AccessCheck,
  options: { truncated: boolean; nowMs?: number }
): Promise<McpTable> {
  const columns = columnsOf(q, docs);
  const e: Encoder = { codec, style: "page", nowMs: options.nowMs ?? Date.now() };
  const texts = docs.flatMap((doc) =>
    columns.map((c) => toText(encodeField(e, q.spec, doc, c.field)))
  );
  const parts = await resolveTexts(texts, codec, check);
  const rows = docs.map((_, i) => parts.slice(i * columns.length, (i + 1) * columns.length));
  // The first column names the record. For a bill that is its number, which
  // is mostly there anyway: then a person does not need to see it twice.
  const textOf = (cell: McpTextPart[]) => cell.map((p) => p.text).join("");
  const from =
    rows.length > 0 && rows.every(([id, ...rest]) => rest.some((c) => textOf(c) === textOf(id)))
      ? 1
      : 0;
  return {
    columns: columns.slice(from).map(({ label, align }) => ({ label, ...(align ? { align } : {}) })),
    rows: rows.map((row) => row.slice(from)),
    ...(options.truncated ? { truncated: true } : {}),
  };
}

// --- Real values, for our own pages only --------------------------------------

/**
 * Drops characters nobody can see. Some reverse the reading direction and
 * could make our own values read as something else.
 */
export function visible(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
    ""
  );
}

/** Throws unless the viewer may read what is touched. */
export type AccessCheck = (capability: Capability, touched: readonly Touched[]) => void;

/** What the handles in some texts lead to; null where one does not open. */
export function targetsIn(
  texts: readonly string[],
  codec: HandleCodec
): Map<string, HandleTarget | null> {
  const targets = new Map<string, HandleTarget | null>();
  for (const text of texts) {
    for (const { handle } of findHandles(text)) {
      if (!targets.has(handle)) targets.set(handle, codec.open(handle));
    }
  }
  return targets;
}

/** A stored value of any kind as text. */
function rawText(value: unknown): string {
  if (isEmpty(value)) return "–";
  if (value instanceof Timestamp) return formatWorkshopDateTime(value.toDate(), "dd.MM.yyyy HH:mm");
  if (value instanceof DocumentReference) return value.id;
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "boolean") return value ? "ja" : "nein";
  if (Array.isArray(value)) return value.map(rawText).join(", ");
  if (isPlainMap(value))
    return Object.values(value)
      .filter((v) => !isEmpty(v))
      .map(rawText)
      .join(", ");
  return String(value);
}

const MAX_VALUE_LENGTH = 2000;
const GONE = "(nicht mehr vorhanden)";

/** The hidden value a handle points at, as it is stored now. */
function hiddenValue(target: Extract<HandleTarget, { type: "value" }>, doc: DocumentSnapshot) {
  return target.field.reduce<unknown>(
    (at, key) =>
      (Array.isArray(at) || isPlainMap(at)) && hasOwn(at, key)
        ? (at as unknown as FieldData)[key]
        : undefined,
    doc.data()
  );
}

function realValue(target: HandleTarget, doc: DocumentSnapshot): string {
  if (!doc.exists) return GONE;
  if (target.type !== "value") return specOfHandle(target.type).title(doc.data()!);
  return rawText(hiddenValue(target, doc)).slice(0, MAX_VALUE_LENGTH);
}

const GET_ALL_LIMIT = 300;

/** The records some handles lead to, once the viewer may read them all. */
async function loadRecords(
  targets: ReadonlyMap<string, HandleTarget | null>,
  check: AccessCheck,
  known: readonly DocumentSnapshot[] = []
): Promise<Map<string, DocumentSnapshot>> {
  const paths = [...new Set([...targets.values()].flatMap((t) => (t ? [t.path] : [])))];

  const byCollection = new Map<CollectionSpec, string[]>();
  for (const path of paths) {
    const spec = specOfPath(path);
    if (!spec) throw new Error("Handle leads to no queryable collection");
    const ids = byCollection.get(spec) ?? [];
    ids.push(path.split("/").pop()!);
    byCollection.set(spec, ids);
  }
  for (const [spec, ids] of byCollection)
    check(spec.capability, [{ collection: spec.collection, ids }]);

  const db = getFirestore();
  const docs = new Map(known.map((doc) => [doc.ref.path, doc]));
  const missing = paths.filter((path) => !docs.has(path));
  for (let i = 0; i < missing.length; i += GET_ALL_LIMIT) {
    const refs = missing.slice(i, i + GET_ALL_LIMIT).map((path) => db.doc(path));
    for (const doc of await db.getAll(...refs)) docs.set(doc.ref.path, doc);
  }
  return docs;
}

/** Replaces every handle in the texts with its current value. */
export async function resolveTexts(
  texts: readonly string[],
  codec: HandleCodec,
  check: AccessCheck
): Promise<McpTextPart[][]> {
  const targets = targetsIn(texts, codec);
  const docs = await loadRecords(targets, check);
  return texts.map((text) => {
    const parts: McpTextPart[] = [];
    let from = 0;
    for (const { handle, index } of findHandles(text)) {
      const target = targets.get(handle);
      if (!target) continue;
      if (index > from) parts.push({ text: text.slice(from, index) });
      parts.push({ text: realValue(target, docs.get(target.path)!), real: true });
      from = index + handle.length;
    }
    if (from < text.length) parts.push({ text: text.slice(from) });
    return parts;
  });
}

// --- Data for pages by Claude ------------------------------------------------

/** The current label of every handle in the texts that opens. */
export async function currentLabels(
  texts: readonly string[],
  codec: HandleCodec,
  check: AccessCheck
): Promise<Record<string, string>> {
  const targets = targetsIn(texts, codec);
  const docs = await loadRecords(targets, check);
  return Object.fromEntries(
    [...targets].flatMap(([handle, target]) =>
      target ? [[handle, realValue(target, docs.get(target.path)!)]] : []
    )
  );
}

function typeOf(spec: CollectionSpec, field: string): Pick<McpPageColumn, "type" | "values"> {
  const rule = field === "id" ? undefined : ruleAt(spec, field);
  if (field === "id") return { type: "record" };
  if (!rule) return { type: "hidden" };
  if (rule === "list") return { type: "list" };
  const values = "values" in rule && rule.values ? { values: rule.values } : {};
  if (rule.kind === "idMap" || ("list" in rule && rule.list)) return { type: "list", ...values };
  switch (rule.kind) {
    case "ref":
    case "id":
      return { type: "record" };
    case "map":
      return { type: "object" };
    default:
      return { type: rule.type === "flag" ? "boolean" : rule.type, ...values };
  }
}

/** Every text in an encoded value; a handle is always a text of its own. */
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsOf) : [];
}

/**
 * Rows with real values, as data for a script: what Claude gets from
 * `query_data`, with a name next to each record's handle and the value itself
 * in place of any other handle.
 */
export async function tablesForPage(
  results: readonly { query: PreparedQuery; docs: readonly DocumentSnapshot[] }[],
  codec: HandleCodec,
  check: AccessCheck,
  nowMs: number
): Promise<Omit<McpPageTable, "truncated">[]> {
  const encoded = results.map(({ query, docs }) => {
    const columns = columnsOf(query, docs);
    return { query, columns, rows: rowsForClaude(query, docs, columns, codec, nowMs) };
  });
  const targets = new Map<string, HandleTarget>();
  for (const text of new Set(encoded.flatMap(({ rows }) => textsOf(rows)))) {
    const target = codec.open(text);
    if (target) targets.set(text, target);
  }
  const known = results.flatMap(({ docs }) => docs);
  const records = await loadRecords(targets, check, known);

  const real = (value: unknown): McpPageCell => {
    if (Array.isArray(value)) return value.map(real);
    if (isPlainMap(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, real(part)]));
    }
    const target = typeof value === "string" ? targets.get(value) : undefined;
    if (!target) return value as McpPageCell;
    const doc = records.get(target.path)!;
    if (target.type !== "value") return { label: realValue(target, doc), handle: value as string };
    const hidden = hiddenValue(target, doc);
    if (isEmpty(hidden)) return null;
    if (typeof hidden === "number" || typeof hidden === "boolean") return hidden;
    if (hidden instanceof Timestamp) return isoDate(hidden);
    // One text also for a value with parts: Claude cannot know which it has.
    return rawText(hidden).slice(0, MAX_VALUE_LENGTH);
  };
  return encoded.map(({ query, columns, rows }) => ({
    columns: columns.map(({ field, label }) => ({
      name: field,
      label,
      ...typeOf(query.spec, field),
    })),
    rows: rows.map((row) => row.map(real)),
  }));
}

// --- What a query reads, in words ----------------------------------------------

const OP_WORDS: Record<FilterSpec["op"], string> = {
  "==": "ist",
  in: "ist eines von",
  contains: "enthält",
  "<": "kleiner als",
  "<=": "höchstens",
  ">": "grösser als",
  ">=": "mindestens",
  empty: "ist leer",
  not_empty: "ist nicht leer",
};

interface QueryToDescribe {
  query: QuerySpec;
  prepared: PreparedQuery;
  /** The field a person fills in, if there is one. */
  blankField?: string;
}

/**
 * German descriptions of queries for the person who sees their results. Made
 * from the query itself, not from Claude's words, so they cannot be dressed up.
 */
export async function describeQueries(
  queries: readonly QueryToDescribe[],
  codec: HandleCodec,
  check: AccessCheck
): Promise<string[]> {
  const texts = await resolveTexts(queries.map(inWords), codec, check);
  return texts.map((parts) => parts.map((p) => p.text).join(""));
}

/** With handles still in it. */
function inWords({ query, prepared: q, blankField }: QueryToDescribe): string {
  const label = (field: string) => {
    const rule = field === "id" ? undefined : ruleAt(q.spec, field);
    return typeof rule === "object" ? rule.label : (HIDDEN_LABELS[field] ?? field);
  };
  const shown = (field: string, value: unknown) => {
    const rule = ruleAt(q.spec, field);
    const values = typeof rule === "object" && "values" in rule ? rule.values : undefined;
    if (typeof value === "boolean") return value ? "ja" : "nein";
    // Quoted: this is Claude's wording inside ours.
    return values?.[String(value)] ?? (typeof value === "string" ? `«${visible(value)}»` : String(value));
  };
  const conditions = (query.filters ?? []).map(({ field, op, value }) => {
    const wanted = value === undefined ? [] : Array.isArray(value) ? value : [value];
    return [label(field), OP_WORDS[op], wanted.map((v) => shown(field, v)).join(", ")]
      .filter(Boolean)
      .join(" ");
  });
  if (query.visit) conditions.unshift(`Besuch ist «${query.visit}»`);
  if (blankField) {
    const person = blankField === "id" ? "Person" : label(blankField);
    conditions.unshift(`${person} ist die gewählte Person`);
  }
  const columns =
    q.fields === "*"
      ? "alle Felder"
      : columnsOf(q, [])
          .slice(1)
          .map((c) => c.label)
          .join(", ");
  const text = [
    [q.spec.label, conditions.join("; ")].filter(Boolean).join(": "),
    `Angezeigt: ${columns}`,
    `Höchstens ${q.limit} Zeilen`,
  ].join(". ");
  return `${text}.`;
}
