// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** A change as our page shows it (ADR-0057): with names, in German. */

import { DocumentReference, getFirestore, type DocumentSnapshot } from "firebase-admin/firestore";
import type { McpChangeItem, McpChangeRecord, McpTextPart } from "@oww/shared";
import {
  COLLECTIONS,
  collectionOf,
  hasOwn,
  type CollectionName,
  type FieldRule,
  type FieldRules,
} from "../query/fields";
import { isEmpty, isPlainMap } from "../query/read";
import { rawText, visible, type AccessCheck } from "../query/render";
import { OPERATIONS } from "./operations";
import { isCopy, wholeRecord, type Data, type RecordWrite } from "./draft";
import type { Phrase } from "./phrase";
import type { PlannedItem } from "./run";

/** Records that can be changed but not queried, because they stand alone. */
const SINGLE_RECORDS: Readonly<Record<string, { title: string; labels: Record<string, string> }>> =
  {
    "config/greetings": {
      title: "Einstellungen",
      labels: {
        howto: "Anleitung für Neue",
        weather: "Wetter",
        rainMm: "Regen ab (mm)",
        snowMaxC: "Schnee bis (°C)",
        heatC: "Hitze ab (°C)",
        frostC: "Frost bis (°C)",
      },
    },
  };

const MAX_SHOWN_CHARS = 2000;
/** Drawings are shown as such; their source is nothing to read. */
const unreadable = (text: string) => text.length > MAX_SHOWN_CHARS || /^\s*<svg\b/.test(text);

type NameOf = (path: string) => string;

function oneValue(value: unknown, rule: FieldRule | undefined, nameOf: NameOf): string {
  if (value instanceof DocumentReference) return nameOf(value.path);
  if (rule?.kind === "id" && typeof value === "string") return nameOf(`${rule.to}/${value}`);
  if (isPlainMap(value)) {
    const words = rule?.kind === "map" ? rule.show?.(value) : null;
    if (words) return visible(words);
    const fields = rule && "fields" in rule ? rule.fields : {};
    return Object.keys({ ...fields, ...value })
      .filter((key) => hasOwn(value, key) && !isEmpty(value[key]))
      .map((key) => {
        const part = fields[key];
        return `${part?.label ?? key}: ${shownValue(value[key], part, nameOf)}`;
      })
      .join(" · ");
  }
  const labels = rule && "values" in rule ? rule.values : undefined;
  if (typeof value === "string") {
    const text = labels && hasOwn(labels, value) ? labels[value] : visible(value);
    return unreadable(text) ? `${text.length} Zeichen` : text;
  }
  if (typeof value === "number" && rule?.money) return value.toFixed(2);
  return rawText(value);
}

function shownValue(value: unknown, rule: FieldRule | undefined, nameOf: NameOf): string {
  if (!Array.isArray(value)) return oneValue(value, rule, nameOf);
  return value.map((v) => oneValue(v, rule, nameOf)).join(value.some(isPlainMap) ? "\n" : ", ");
}

function rowsOf(write: RecordWrite, nameOf: NameOf): McpChangeRecord["rows"] {
  const name = collectionOf(write.ref.path);
  const labels = SINGLE_RECORDS[write.ref.path]?.labels;
  const omitted = name ? COLLECTIONS[name].omitted : [];
  return write.fields.flatMap((change) => {
    if (omitted.includes(change.path.join("."))) return [];
    let rule: FieldRule | undefined;
    let fields: FieldRules | undefined = name ? COLLECTIONS[name].fields : undefined;
    const path = change.path.map((key) => {
      if (rule?.kind === "idMap") {
        const label = nameOf(`${rule.to}/${key}`);
        fields = rule.fields;
        rule = { kind: "map", label, fields };
        return label;
      }
      rule = fields && hasOwn(fields, key) ? fields[key] : undefined;
      fields = rule && "fields" in rule ? rule.fields : undefined;
      return rule?.label ?? labels?.[key] ?? key;
    });
    // Of a long list of records only what comes and goes.
    if (rule?.kind === "id" && rule.list && write.kind === "update") {
      const [had, has] = [change.before, change.after].map((v) => (Array.isArray(v) ? v : []));
      const only = (these: unknown[], those: unknown[]) =>
        shownValue(
          these.filter((v) => !those.includes(v)),
          rule,
          nameOf
        ) || null;
      const [gone, added] = [only(had, has), only(has, had)];
      const label = path.join(" · ");
      return [
        ...(added ? [{ label: `${label} dazu`, before: null, after: added }] : []),
        ...(gone ? [{ label: `${label} weg`, before: gone, after: null }] : []),
      ];
    }
    const text = (side: "before" | "after") =>
      isEmpty(change[side]) ? null : shownValue(change[side], rule, nameOf) || null;
    const row = { label: path.join(" · "), before: text("before"), after: text("after") };
    // Nothing to see, such as an empty line that is now missing.
    return row.before === null && row.after === null ? [] : [row];
  });
}

const isSwitchedOff = ({ kind, fields }: RecordWrite) =>
  kind === "update" &&
  fields.some(({ path, after }) => path.join() === "active" && after === false);

/** Of a planned item, or of a stored one, which knows less. */
export type ShownItem = Pick<PlannedItem, "index" | "op" | "label" | "writes" | "effects"> &
  Partial<PlannedItem>;

const GONE = "(nicht mehr vorhanden)";

export async function itemsForPage(
  items: readonly ShownItem[],
  problems: readonly Phrase[],
  check: AccessCheck
): Promise<{ items: McpChangeItem[]; problems: McpTextPart[][] }> {
  const build = (nameOf: NameOf) => {
    const sentence = (phrase: Phrase): McpTextPart[] =>
      phrase.map((part) =>
        typeof part === "string" ? { text: part } : { text: nameOf(part.path), real: true }
      );
    return {
      items: items.map((item): McpChangeItem => ({
        index: item.index,
        label: item.label,
        selected: item.selected ?? true,
        needs: item.needs ?? [],
        records: item.writes
          .filter((write) => !isCopy(write))
          .map((write) => ({
            title: nameOf(write.ref.path),
            kind: write.kind,
            rows: rowsOf(write, nameOf),
            ...(isSwitchedOff(write) ? { off: true as const } : {}),
          })),
        effects: item.effects.map(sentence),
        problem: item.problem ? sentence(item.problem) : null,
        preview: item.preview ?? null,
        ...(OPERATIONS[item.op].recordsAreDetails ? { recordsAreDetails: true as const } : {}),
      })),
      problems: problems.map(sentence),
    };
  };

  // Once to see which records are named, once with their names.
  const paths = new Set<string>();
  build((path) => {
    paths.add(path);
    return "";
  });
  const names = await namesOf([...paths], items, check);
  return build((path) => names.get(path) ?? GONE);
}

/** Refused unless the viewer may read what is named. */
export async function namesOf(
  paths: readonly string[],
  items: readonly Pick<ShownItem, "writes">[],
  check: AccessCheck
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const wanted = new Map<string, CollectionName>();
  for (const path of paths) {
    const collection = collectionOf(path);
    if (collection) wanted.set(path, collection);
    else names.set(path, SINGLE_RECORDS[path]?.title ?? "Eintrag");
  }
  for (const collection of new Set(wanted.values())) {
    const ids = [...wanted].filter(([, c]) => c === collection).map(([p]) => p.split("/").pop()!);
    check(COLLECTIONS[collection].capability, [{ collection, ids }]);
  }

  // One that a change creates or deletes is not there to be read.
  const own = new Map<string, Data>();
  for (const write of items.flatMap((item) => item.writes)) {
    if (write.kind !== "update") own.set(write.ref.path, wholeRecord(write));
  }
  const db = getFirestore();
  const refs = [...wanted.keys()].map((path) => db.doc(path));
  const docs: DocumentSnapshot[] = refs.length > 0 ? await db.getAll(...refs) : [];
  for (const doc of docs) {
    const data = doc.data() ?? own.get(doc.ref.path);
    if (data) names.set(doc.ref.path, visible(COLLECTIONS[wanted.get(doc.ref.path)!].title(data)));
  }
  return names;
}
