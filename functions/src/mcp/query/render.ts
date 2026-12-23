// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Turns documents into what may be shown (ADR-0055): plain fields as they
 * are, ids and hidden fields encrypted in place, and nothing of any other
 * field. Our own pages take the same output and decrypt it, so both sides
 * see the same result and there is one gate only.
 */

import {
  DocumentReference,
  Timestamp,
  getFirestore,
  type DocumentSnapshot,
} from "firebase-admin/firestore";
import type { McpPageCell, McpPageColumn, McpPageTable, McpTable, McpTextPart } from "@oww/shared";
import { formatWorkshopDateTime } from "../../util/workshop_timezone";
import { READ_CAPABILITIES, type Capability, type Touched } from "../capabilities";
import {
  COLLECTIONS,
  collectionOf,
  hasOwn,
  ruleAt,
  type CollectionName,
  type CollectionSpec,
  type DerivedRule,
  type FieldData,
  type FieldRule,
  type FieldRules,
} from "./fields";
import { findSealed, type HandleCodec, type HiddenValue, type Opened } from "./handles";
import {
  isEmpty,
  isPlainMap,
  storedAt,
  type FilterSpec,
  type PreparedQuery,
  type QuerySpec,
} from "./read";

/** "claude": plain JSON. "page": German text, ids and hidden values still encrypted. */
type Style = "claude" | "page";

interface Encoder {
  codec: HandleCodec;
  style: Style;
  nowMs: number;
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

const MAX_VALUE_LENGTH = 2000;

function hide(e: Encoder, value: unknown): string {
  if (value instanceof Timestamp) return e.codec.hidden({ date: isoDate(value) });
  if (typeof value === "number" || typeof value === "boolean") return e.codec.hidden(value);
  return e.codec.hidden(rawText(value).slice(0, MAX_VALUE_LENGTH));
}

/** Without a rule: a plain field holds something it should not. */
function encodeOne(e: Encoder, value: unknown, rule: FieldRule | undefined): unknown {
  if (isEmpty(value)) return null;
  if (rule?.kind === "hidden") return hide(e, value);
  if (value instanceof DocumentReference) return e.codec.record(value.path) ?? hide(e, value);
  if (rule?.kind === "map" && isPlainMap(value)) return encodeMap(e, value, rule.fields);
  if (rule?.kind === "id" && typeof value === "string") {
    return e.codec.record(`${rule.to}/${value}`) ?? hide(e, value);
  }
  const shown = rule && approvedScalar(value, rule);
  return shown === undefined ? hide(e, value) : formatScalar(shown, rule!, e.style);
}

/** Only what has a rule: the keys of a map can be data themselves. */
function encodeMap(e: Encoder, map: FieldData, fields: FieldRules): FieldData {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, rule]): [string, unknown][] => {
      if (rule.kind === "synthetic") {
        const derived = encodeSynthetic(e, map, rule.fields);
        return e.style === "page" ? Object.entries(derived) : [[key, derived]];
      }
      if (!hasOwn(map, key)) return [];
      return [[e.style === "page" ? rule.label : key, encode(e, map[key], rule)]];
    })
  );
}

function encodeDerived(e: Encoder, data: FieldData, rule: DerivedRule): unknown {
  const value = approvedScalar(rule.compute(data, e.nowMs), rule);
  return value === undefined ? null : formatScalar(value, rule, e.style);
}

function encodeSynthetic(
  e: Encoder,
  data: FieldData,
  fields: Readonly<Record<string, DerivedRule>>
): FieldData {
  return Object.fromEntries(
    Object.entries(fields).map(([key, rule]) => [
      e.style === "page" ? rule.label : key,
      encodeDerived(e, data, rule),
    ])
  );
}

function encode(e: Encoder, value: unknown, rule: FieldRule): unknown {
  if (isEmpty(value)) return null;
  if (rule.kind === "idMap") {
    // Accounts from before #843 hold a list of references instead.
    if (Array.isArray(value)) return value.map((v) => encodeOne(e, v, undefined));
    if (!isPlainMap(value)) return encodeOne(e, value, undefined);
    const entries = Object.entries(value).map(([id, entry]): [string, unknown] => [
      e.codec.record(`${rule.to}/${id}`) ?? hide(e, id),
      isPlainMap(entry) ? encodeMap(e, entry, rule.fields) : encodeOne(e, entry, undefined),
    ]);
    // Each entry names its record itself, which is enough to read.
    return e.style === "page" ? entries.map(([, entry]) => entry) : Object.fromEntries(entries);
  }
  const list = "list" in rule && rule.list;
  if (list && Array.isArray(value)) return value.map((v) => encodeOne(e, v, rule));
  return encodeOne(e, value, list ? undefined : rule);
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
  // `prepareQuery` has checked the fields, so this is only the last gate.
  if (typeof rule !== "object") return null;
  if (rule.kind === "derived") return encodeDerived(e, data, rule);
  if (rule.kind === "synthetic") return encodeSynthetic(e, data, rule.fields);
  return encode(e, storedAt(data, field), rule);
}

// --- Results ----------------------------------------------------------------

export interface Column {
  field: string;
  label: string;
  align?: "right";
}

const labelOf = (spec: CollectionSpec, field: string): string => {
  const rule = field === "id" ? undefined : ruleAt(spec, field);
  return typeof rule === "object" ? rule.label : field === "id" ? "Eintrag" : field;
};

/** Each computed value is a column of its own, as if one had asked for it. */
function listedFields(fields: FieldRules, all: boolean): string[] {
  return Object.entries(fields).flatMap(([name, rule]) => {
    if (rule.kind === "synthetic") {
      return listedFields(rule.fields, all).map((part) => `${name}.${part}`);
    }
    return all || !rule.extra ? [name] : [];
  });
}

export function columnsOf(q: PreparedQuery): Column[] {
  const fields = Array.isArray(q.fields) ? q.fields : listedFields(q.spec.fields, q.fields === "*");
  return ["id", ...fields].map((field) => {
    const rule = field === "id" ? undefined : ruleAt(q.spec, field);
    const numeric =
      typeof rule === "object" && "type" in rule && rule.type === "number" && !("list" in rule);
    return {
      field,
      label: labelOf(q.spec, field),
      ...(numeric ? { align: "right" as const } : {}),
    };
  });
}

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
  const columns = columnsOf(q);
  const e: Encoder = {
    codec,
    style: "page",
    nowMs: options.nowMs ?? Date.now(),
  };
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
    columns: columns
      .slice(from)
      .map(({ label, align }) => ({ label, ...(align ? { align } : {}) })),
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

/** Everything encrypted in some texts; null where it does not open. */
export function openedIn(texts: readonly string[], codec: HandleCodec): Map<string, Opened | null> {
  const opened = new Map<string, Opened | null>();
  for (const text of texts) {
    for (const { sealed } of findSealed(text)) {
      if (!opened.has(sealed)) opened.set(sealed, codec.open(sealed));
    }
  }
  return opened;
}

/** A stored value of any kind as text. */
export function rawText(value: unknown): string {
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

const GONE = "(nicht mehr vorhanden)";

/** Of a record as it is now; of a hidden value as it was when Claude got it. */
function realText(opened: Opened, records: ReadonlyMap<string, DocumentSnapshot>): string {
  if (opened.type === "hidden") return hiddenText(opened.value);
  const data = records.get(opened.path)!.data();
  return data ? COLLECTIONS[opened.collection].title(data) : GONE;
}

function hiddenText(value: HiddenValue): string {
  return rawText(typeof value === "object" ? Timestamp.fromDate(new Date(value.date)) : value);
}

/**
 * A hidden value in a text by Claude does not say where it is from, so only
 * somebody who may read everything gets to see it.
 */
function checkHidden(opened: ReadonlyMap<string, Opened | null>, check: AccessCheck): void {
  if ([...opened.values()].some((o) => o?.type === "hidden")) {
    for (const capability of READ_CAPABILITIES) check(capability, []);
  }
}

const GET_ALL_LIMIT = 300;

/** The records some handles lead to, once the viewer may read them all. */
async function loadRecords(
  opened: ReadonlyMap<string, Opened | null>,
  check: AccessCheck,
  known: readonly DocumentSnapshot[] = []
): Promise<Map<string, DocumentSnapshot>> {
  const paths = [
    ...new Set([...opened.values()].flatMap((o) => (o?.type === "record" ? [o.path] : []))),
  ];
  const byCollection = new Map<CollectionName, string[]>();
  for (const path of paths) {
    const name = collectionOf(path)!;
    byCollection.set(name, [...(byCollection.get(name) ?? []), path.split("/").pop()!]);
  }
  for (const [name, ids] of byCollection) {
    check(COLLECTIONS[name].capability, [{ collection: name, ids }]);
  }

  const db = getFirestore();
  const docs = new Map(known.map((doc) => [doc.ref.path, doc]));
  const missing = paths.filter((path) => !docs.has(path));
  for (let i = 0; i < missing.length; i += GET_ALL_LIMIT) {
    const refs = missing.slice(i, i + GET_ALL_LIMIT).map((path) => db.doc(path));
    for (const doc of await db.getAll(...refs)) docs.set(doc.ref.path, doc);
  }
  return docs;
}

/** Replaces everything encrypted in the texts with its real value. */
export async function resolveTexts(
  texts: readonly string[],
  codec: HandleCodec,
  check: AccessCheck
): Promise<McpTextPart[][]> {
  const opened = openedIn(texts, codec);
  const records = await loadRecords(opened, check);
  return texts.map((text) => {
    const parts: McpTextPart[] = [];
    let from = 0;
    for (const { sealed, index } of findSealed(text)) {
      const found = opened.get(sealed);
      if (!found) continue;
      if (index > from) parts.push({ text: text.slice(from, index) });
      parts.push({ text: realText(found, records), real: true });
      from = index + sealed.length;
    }
    if (from < text.length) parts.push({ text: text.slice(from) });
    return parts;
  });
}

// --- Data for pages by Claude ------------------------------------------------

/** The real value of everything encrypted in the texts that opens. */
export async function currentLabels(
  texts: readonly string[],
  codec: HandleCodec,
  check: AccessCheck
): Promise<Record<string, string>> {
  const opened = openedIn(texts, codec);
  checkHidden(opened, check);
  const records = await loadRecords(opened, check);
  return Object.fromEntries(
    [...opened].flatMap(([sealed, found]) => (found ? [[sealed, realText(found, records)]] : []))
  );
}

function typeOf(spec: CollectionSpec, field: string): Pick<McpPageColumn, "type" | "values"> {
  const rule = field === "id" ? undefined : ruleAt(spec, field);
  if (typeof rule !== "object") return { type: "record" };
  const values = "values" in rule && rule.values ? { values: rule.values } : {};
  if ("list" in rule && rule.list) return { type: "list", ...values };
  switch (rule.kind) {
    case "ref":
    case "id":
      return { type: "record" };
    case "map":
    case "idMap":
    case "synthetic":
      return { type: "object" };
    case "hidden":
      return { type: "hidden" };
    default:
      return { type: rule.type === "flag" ? "boolean" : rule.type, ...values };
  }
}

/** Every text in an encoded value; what is encrypted is a text of its own. */
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsOf) : [];
}

/**
 * Rows with real values, as data for a script: what Claude gets from
 * `query_data`, with a name next to each record's handle and hidden values
 * decrypted.
 */
export async function tablesForPage(
  results: readonly {
    query: PreparedQuery;
    docs: readonly DocumentSnapshot[];
  }[],
  codec: HandleCodec,
  check: AccessCheck,
  nowMs: number
): Promise<Omit<McpPageTable, "truncated">[]> {
  const encoded = results.map(({ query, docs }) => {
    const columns = columnsOf(query);
    return {
      query,
      columns,
      rows: rowsForClaude(query, docs, columns, codec, nowMs),
    };
  });
  const opened = new Map<string, Opened>();
  for (const text of new Set(encoded.flatMap(({ rows }) => textsOf(rows)))) {
    const found = codec.open(text);
    if (found) opened.set(text, found);
  }
  const known = results.flatMap(({ docs }) => docs);
  const records = await loadRecords(opened, check, known);

  const real = (value: unknown): McpPageCell => {
    if (Array.isArray(value)) return value.map(real);
    if (isPlainMap(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, real(part)]));
    }
    const found = typeof value === "string" ? opened.get(value) : undefined;
    if (!found) return value as McpPageCell;
    if (found.type === "record") {
      return { label: realText(found, records), handle: value as string };
    }
    return typeof found.value === "object" ? found.value.date : found.value;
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
  const words = queries.map(inWords);
  checkHidden(openedIn(words, codec), check);
  const texts = await resolveTexts(words, codec, check);
  return texts.map((parts) => parts.map((p) => p.text).join(""));
}

/** With handles still in it. */
function inWords({ query, prepared: q, blankField }: QueryToDescribe): string {
  const label = (field: string) => labelOf(q.spec, field);
  const shown = (field: string, value: unknown) => {
    const rule = ruleAt(q.spec, field);
    const values = typeof rule === "object" && "values" in rule ? rule.values : undefined;
    if (typeof value === "boolean") return value ? "ja" : "nein";
    // Quoted: this is Claude's wording inside ours.
    return (
      values?.[String(value)] ?? (typeof value === "string" ? `«${visible(value)}»` : String(value))
    );
  };
  const conditions = (query.filters ?? []).map(({ field, op, value }) => {
    const wanted = value === undefined ? [] : Array.isArray(value) ? value : [value];
    return [label(field), OP_WORDS[op], wanted.map((v) => shown(field, v)).join(", ")]
      .filter(Boolean)
      .join(" ");
  });
  if (query.parent) conditions.unshift(`Gehört zu «${query.parent}»`);
  if (blankField) {
    const person = blankField === "id" ? "Person" : label(blankField);
    conditions.unshift(`${person} ist die gewählte Person`);
  }
  const columns =
    q.fields === "*"
      ? "alle Felder"
      : columnsOf(q)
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
