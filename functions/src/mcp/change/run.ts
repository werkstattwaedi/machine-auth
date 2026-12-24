// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Runs the operations of a change over a draft (ADR-0057), for the preview
 * and for «Anwenden» alike.
 */

import { createHash } from "crypto";
import {
  DocumentReference,
  Timestamp,
  getFirestore,
  type Transaction,
} from "firebase-admin/firestore";
import type { McpChangePreview } from "@oww/shared";
import { collectionOf } from "../query/fields";
import { isPlainMap } from "../query/read";
import { Draft, isCopy, type Data, type RecordWrite } from "./draft";
import { AREAS, OPERATIONS } from "./operations";
import { mustExist, type AreaName, type Describe, type PlanContext } from "./operation";
import { PlanRefusal, refuse, say, type Phrase } from "./phrase";

/** An operation as it is stored: checked, with real references. */
export interface PlannedOperation {
  op: string;
  /** Of its fields when it was proposed (`shapeOf`): a deploy may change them. */
  shape: string;
  /** Label under which later operations name the record it creates. */
  as?: string;
  input: Record<string, unknown>;
}

export interface PlannedItem {
  index: number;
  op: string;
  label: string;
  /** Unticked, or builds on one that is. */
  selected: boolean;
  /** Operations whose new records it uses. */
  needs: number[];
  writes: RecordWrite[];
  effects: Phrase[];
  problem: Phrase | null;
  preview: McpChangePreview | null;
  /** See `PlanContext.after`. */
  steps: (() => Promise<Phrase | null>)[];
  /** How many the steps send. */
  mails: number;
}

/** The person waits while each is made and sent. */
const MAX_MAILS = 20;

export interface BatchResult {
  draft: Draft;
  items: PlannedItem[];
  /** About the whole change, not about one operation. */
  problems: Phrase[];
  /** Everything selected can be applied, and there is something. */
  applicable: boolean;
  /** The written records as they are afterwards. */
  records: { ref: DocumentReference; data: Data }[];
  /** Same text = same result. */
  fingerprint: string;
  /** Writes it all. Nothing can be read in the transaction after it. */
  commit(): void;
}

/** Labels a value refers to, as `{ new: label }` at any depth. */
function labelsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(labelsIn);
  if (!isPlainMap(value)) return [];
  const keys = Object.keys(value);
  if (keys.length === 1 && typeof value.new === "string") return [value.new];
  return keys.flatMap((key) => labelsIn(value[key]));
}

/** As long as Firestore's own, and the same every time. */
const idFor = (id: string, key: string): string =>
  createHash("sha256").update(`${id}/${key}`).digest("hex").slice(0, 20);

/** Begins every area before anything else is read; the rest of its work follows. */
export async function beginAreas(
  tx: Transaction,
  names: Iterable<AreaName>
): Promise<{ finish: () => void; check: (draft: Draft) => Promise<Phrase[]> }> {
  const areas = [...new Set(names)].map((name) => AREAS[name]);
  const finishers: (() => void)[] = [];
  for (const area of areas) if (area.begin) finishers.push(await area.begin(tx));
  return {
    finish: () => finishers.forEach((finish) => finish()),
    check: async (draft) => {
      const problems: Phrase[] = [];
      for (const area of areas) problems.push(...((await area.check?.(draft)) ?? []));
      return problems;
    },
  };
}

export async function runBatch(
  tx: Transaction,
  operations: readonly PlannedOperation[],
  /** One per operation, for the record it may create. */
  newIds: readonly string[],
  uid: string,
  skip: ReadonlySet<number> = new Set()
): Promise<BatchResult> {
  const now = Timestamp.now();
  const areas = await beginAreas(
    tx,
    operations.map(({ op }) => OPERATIONS[op].area)
  );
  const draft = new Draft(tx);
  const created = new Map<string, DocumentReference>();
  const indexOf = new Map(operations.flatMap(({ as }, i) => (as ? [[as, i]] : [])));
  const items: PlannedItem[] = [];
  const describe = new Map<PlannedItem, Describe>();

  for (const [index, { op, as, input }] of operations.entries()) {
    const operation = OPERATIONS[op];
    const needs = [...new Set(labelsIn(input))].flatMap((label) => {
      const from = indexOf.get(label);
      // Its own label, or a later one, names nothing yet: `load` refuses it.
      return from !== undefined && from < index ? [from] : [];
    });
    const selected = !skip.has(index) && needs.every((i) => items[i].selected);
    const item: PlannedItem = {
      index,
      op,
      label: operation.label(input as never),
      selected,
      needs,
      writes: [],
      effects: [],
      problem: null,
      preview: null,
      steps: [],
      mails: 0,
    };
    items.push(item);

    const ctx: PlanContext = {
      draft,
      uid,
      now,
      async load(value, collection) {
        if (isPlainMap(value) && typeof value.$ref === "string") {
          if (collectionOf(value.$ref) !== collection) {
            throw refuse`Hier braucht es einen Eintrag aus «${collection}».`;
          }
          return mustExist(draft, getFirestore().doc(value.$ref));
        }
        const ref = isPlainMap(value) && created.get(String(value.new));
        if (!ref) {
          throw refuse`Den neuen Eintrag, auf den sich das bezieht, gibt es in dieser Änderung nicht.`;
        }
        if (collectionOf(ref.path) !== collection) {
          throw refuse`Hier braucht es einen Eintrag aus «${collection}».`;
        }
        return mustExist(draft, ref);
      },
      async create(collection, key) {
        const ref = collection.doc(key === undefined ? newIds[index] : idFor(newIds[index], key));
        if (await draft.get(ref)) throw new Error("The id of a new record is taken");
        if (as && key === undefined) created.set(as, ref);
        return ref;
      },
      after(step, mails = 1) {
        item.steps.push(step);
        item.mails += mails;
      },
    };

    const mark = draft.mark();
    try {
      const later = await operation.plan(ctx, input as never);
      item.writes = draft.writesSince(mark);
      if (selected) describe.set(item, later);
      else item.preview = (await later()).preview ?? null;
    } catch (err) {
      if (!(err instanceof PlanRefusal)) throw err;
      draft.rollback(mark);
      if (as) created.delete(as);
      // An unticked one may well refuse without what it builds on.
      item.problem = selected ? err.phrase : null;
    }
    if (!selected) {
      // It still shows what it would do, but nothing after it builds on that.
      draft.rollback(mark);
      if (as) created.delete(as);
    }
  }
  for (const [item, later] of describe) {
    const { effects, preview } = await later();
    item.effects = item.writes.length > 0 ? effects : [say`Das ist schon so.`];
    item.preview = preview ?? null;
  }

  const chosen = items.filter((item) => item.selected);
  sayOnce(chosen);
  const problems = await areas.check(draft);
  if (chosen.reduce((sum, { mails }) => sum + mails, 0) > MAX_MAILS) {
    problems.push(say`Das sind mehr als ${MAX_MAILS} Mails auf einmal. Teile es auf.`);
  }
  const records: BatchResult["records"] = [];
  for (const { ref } of draft.writes()) {
    const data = await draft.get(ref);
    if (data) records.push({ ref, data });
  }
  return {
    draft,
    items,
    problems,
    records,
    applicable:
      problems.length === 0 &&
      chosen.every((item) => !item.problem) &&
      chosen.some((item) => item.writes.length > 0),
    fingerprint: fingerprintOf(chosen, problems, now),
    commit() {
      draft.flush(uid);
      areas.finish();
    },
  };
}

/**
 * Effects are about the whole change, so operations on the same record say the
 * same. The last one keeps the sentence.
 */
function sayOnce(items: readonly PlannedItem[]): void {
  const said = new Set<string>();
  for (const item of [...items].reverse()) {
    const paths = item.writes.filter((write) => !isCopy(write)).map(({ ref }) => ref.path);
    const keys = (effect: Phrase) => paths.map((path) => plainJson([path, effect]));
    item.effects = item.effects.filter((effect) => !keys(effect).some((key) => said.has(key)));
    item.effects.flatMap(keys).forEach((key) => said.add(key));
  }
}

function plain(value: unknown, now?: Timestamp): unknown {
  if (value instanceof DocumentReference) return { ref: value.path };
  if (value instanceof Timestamp) return now?.isEqual(value) ? "now" : { ms: value.toMillis() };
  if (Array.isArray(value)) return value.map((v) => plain(v, now));
  if (isPlainMap(value)) {
    // Firestore returns the keys of a map in its own order.
    const keys = Object.keys(value).sort();
    return Object.fromEntries(keys.map((key) => [key, plain(value[key], now)]));
  }
  return value;
}

/** Also the size of what a change stores, near enough. */
export const plainJson = (value: unknown, now?: Timestamp): string =>
  JSON.stringify(plain(value, now));

function fingerprintOf(items: readonly PlannedItem[], problems: Phrase[], now: Timestamp): string {
  const shown = items.map(({ index, writes, effects, problem, preview }) => ({
    index,
    writes: writes.map(({ ref, kind, fields }) => ({ ref, kind, fields })),
    effects,
    problem,
    preview,
  }));
  return createHash("sha256")
    .update(plainJson([shown, problems], now))
    .digest("hex");
}
