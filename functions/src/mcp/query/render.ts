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
import type { McpTable, McpTextPart } from "@oww/shared";
import { formatWorkshopDateTime } from "../../util/workshop_timezone";
import type { Capability, Touched } from "../capabilities";
import {
  COLLECTIONS,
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

function formatScalar(value: unknown, rule: FieldRule, style: Style): unknown {
  if (value instanceof Timestamp) {
    return formatWorkshopDateTime(
      value.toDate(),
      style === "page" ? "dd.MM.yyyy HH:mm" : "yyyy-MM-dd'T'HH:mm:ssXXX"
    );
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

function realValue(target: HandleTarget, doc: DocumentSnapshot): string {
  if (!doc.exists) return GONE;
  if (target.type !== "value") return specOfHandle(target.type).title(doc.data()!);
  const value = target.field.reduce<unknown>(
    (at, key) =>
      (Array.isArray(at) || isPlainMap(at)) && hasOwn(at, key)
        ? (at as unknown as FieldData)[key]
        : undefined,
    doc.data()
  );
  return rawText(value).slice(0, MAX_VALUE_LENGTH);
}

const GET_ALL_LIMIT = 300;

/** Replaces every handle in the texts with its current value. */
export async function resolveTexts(
  texts: readonly string[],
  codec: HandleCodec,
  check: AccessCheck
): Promise<McpTextPart[][]> {
  const targets = targetsIn(texts, codec);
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
  const docs = new Map<string, DocumentSnapshot>();
  for (let i = 0; i < paths.length; i += GET_ALL_LIMIT) {
    const refs = paths.slice(i, i + GET_ALL_LIMIT).map((path) => db.doc(path));
    for (const doc of await db.getAll(...refs)) docs.set(doc.ref.path, doc);
  }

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

/**
 * German description of a query for the person who fills in the blank. Made
 * from the query itself, not from Claude's words, so it cannot be dressed up.
 */
export async function describeQuery(
  query: QuerySpec,
  q: PreparedQuery,
  blankField: string,
  codec: HandleCodec,
  check: AccessCheck
): Promise<string> {
  const label = (field: string) => {
    const rule = field === "id" ? undefined : ruleAt(q.spec, field);
    return typeof rule === "object" ? rule.label : (HIDDEN_LABELS[field] ?? field);
  };
  const shown = (field: string, value: unknown) => {
    const rule = ruleAt(q.spec, field);
    const values = typeof rule === "object" && "values" in rule ? rule.values : undefined;
    if (typeof value === "boolean") return value ? "ja" : "nein";
    // Quoted: this is Claude's wording inside ours.
    return values?.[String(value)] ?? (typeof value === "string" ? `«${value}»` : String(value));
  };
  const conditions = (query.filters ?? []).map(({ field, op, value }) => {
    const wanted = value === undefined ? [] : Array.isArray(value) ? value : [value];
    return [label(field), OP_WORDS[op], wanted.map((v) => shown(field, v)).join(", ")]
      .filter(Boolean)
      .join(" ");
  });
  const person = blankField === "id" ? "Person" : label(blankField);
  const columns =
    q.fields === "*"
      ? "alle Felder"
      : columnsOf(q, [])
          .slice(1)
          .map((c) => c.label)
          .join(", ");
  const text = [
    `${q.spec === COLLECTIONS.visit_items ? "Positionen eines Besuchs" : q.spec.label}: ` +
      [`${person} ist die gewählte Person`, ...conditions].join("; "),
    `Angezeigt: ${columns}`,
    `Höchstens ${q.limit} Zeilen`,
  ].join(". ");
  const [parts] = await resolveTexts([`${text}.`], codec, check);
  return parts.map((p) => p.text).join("");
}
