// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The database with a change already laid over it (ADR-0057). Plans read and
 * write only through it, so each one sees what the operations before it do,
 * and nothing is written until `flush`: the preview just doesn't call it.
 */

import {
  DocumentReference,
  FieldPath,
  FieldValue,
  Timestamp,
  type CollectionReference,
  type Query,
  type Transaction,
} from "firebase-admin/firestore";
import { hasOwn } from "../query/fields";
import { isPlainMap } from "../query/read";

export type Data = Record<string, unknown>;

/** `before` / `after` are missing where the field is. */
export interface FieldChange {
  path: string[];
  before?: unknown;
  after?: unknown;
}

export interface RecordWrite {
  ref: DocumentReference;
  kind: "create" | "update" | "delete";
  fields: FieldChange[];
}

/** Written by `flush` itself, and no part of what a change is about. */
const STAMPS = ["modifiedBy", "modifiedAt"];

function withoutStamps(data: Data): Data {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !STAMPS.includes(key)));
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Timestamp) return b instanceof Timestamp && a.isEqual(b);
  if (a instanceof DocumentReference) return b instanceof DocumentReference && a.path === b.path;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  if (!isPlainMap(a) || !isPlainMap(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => hasOwn(b, key) && sameValue(a[key], b[key]))
  );
}

/**
 * One level into maps: `permissions` and `when` hold independent things by
 * key, and undoing one must not touch the others.
 */
export function fieldChanges(before: Data, after: Data, path: string[] = []): FieldChange[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys.flatMap((key): FieldChange[] => {
    const at = [...path, key];
    const had = hasOwn(before, key);
    const has = hasOwn(after, key);
    if (had && has) {
      const [a, b] = [before[key], after[key]];
      if (sameValue(a, b)) return [];
      if (path.length === 0 && isPlainMap(a) && isPlainMap(b)) return fieldChanges(a, b, at);
    }
    return [
      { path: at, ...(had ? { before: before[key] } : {}), ...(has ? { after: after[key] } : {}) },
    ];
  });
}

/** Follows from another record of the same change, which is the one to show. */
export const isCopy = ({ ref, kind, fields }: RecordWrite): boolean =>
  kind === "update" &&
  ref.parent.id === "users" &&
  fields.every(({ path }) => path[0] === "activeMembership");

function recordWrite(
  ref: DocumentReference,
  before: Data | null,
  after: Data | null
): RecordWrite | null {
  if (!before && !after) return null;
  const fields = fieldChanges(withoutStamps(before ?? {}), withoutStamps(after ?? {}));
  if (before && after) return fields.length > 0 ? { ref, kind: "update", fields } : null;
  return { ref, kind: before ? "delete" : "create", fields };
}

export class Draft {
  private readonly refs = new Map<string, DocumentReference>();
  private readonly stored = new Map<string, Data | null>();
  private planned = new Map<string, Data | null>();
  private readonly collections = new Set<string>();

  constructor(private readonly tx: Transaction) {}

  /** As it is after the operations so far; null if there is no such record. */
  async get(ref: DocumentReference): Promise<Data | null> {
    if (!this.stored.has(ref.path)) {
      const doc = await this.tx.get(ref);
      this.remember(ref, doc.data() ?? null);
    }
    return this.current(ref.path);
  }

  /** As it is in the database, without the change. */
  async before(ref: DocumentReference): Promise<Data | null> {
    await this.get(ref);
    return this.stored.get(ref.path) ?? null;
  }

  /** Every record of a small collection, by id. */
  async all(collection: CollectionReference): Promise<Map<string, Data>> {
    if (!this.collections.has(collection.path)) {
      for (const doc of (await this.tx.get(collection)).docs) {
        if (!this.stored.has(doc.ref.path)) this.remember(doc.ref, doc.data());
      }
      this.collections.add(collection.path);
    }
    return new Map(
      [...this.refs.values()].flatMap((ref): [string, Data][] => {
        const data = ref.parent.path === collection.path ? this.current(ref.path) : null;
        return data ? [[ref.id, data]] : [];
      })
    );
  }

  /**
   * The records a query finds, as they are after the operations so far.
   * `matches` must ask the same as the query, of one record.
   */
  async find(
    collection: CollectionReference,
    query: Query,
    matches: (data: Data) => boolean
  ): Promise<{ ref: DocumentReference; data: Data }[]> {
    for (const doc of (await this.tx.get(query)).docs) {
      if (!this.stored.has(doc.ref.path)) this.remember(doc.ref, doc.data());
    }
    return [...this.refs.values()].flatMap((ref) => {
      const data = ref.parent.path === collection.path ? this.current(ref.path) : null;
      return data && matches(data) ? [{ ref, data }] : [];
    });
  }

  /** Whether the database has any record like that; not for what the change itself writes. */
  async finds(query: Query): Promise<boolean> {
    return !(await this.tx.get(query.limit(1).select())).empty;
  }

  /** How many records a collection holds, without reading them. */
  async count(collection: CollectionReference): Promise<number> {
    const { count } = (await this.tx.get(collection.count())).data();
    return this.writes().reduce(
      (sum, { ref, kind }) =>
        ref.parent.path !== collection.path || kind === "update"
          ? sum
          : sum + (kind === "create" ? 1 : -1),
      count
    );
  }

  /** The whole record as it should be; null deletes it. It must have been read. */
  put(ref: DocumentReference, data: Data | null): void {
    if (!this.stored.has(ref.path)) throw new Error("A record must be read before it is written");
    this.planned.set(ref.path, data);
  }

  mark(): ReadonlyMap<string, Data | null> {
    return new Map(this.planned);
  }

  rollback(mark: ReadonlyMap<string, Data | null>): void {
    this.planned = new Map(mark);
  }

  /** What was written since the mark, against how it was then. */
  writesSince(mark: ReadonlyMap<string, Data | null>): RecordWrite[] {
    return [...this.planned].flatMap(([path, after]) => {
      const before = mark.has(path) ? mark.get(path)! : this.stored.get(path)!;
      return recordWrite(this.refs.get(path)!, before, after) ?? [];
    });
  }

  /** All of it, against the database. */
  writes(): RecordWrite[] {
    return this.writesSince(new Map());
  }

  /** Last of all: Firestore reads nothing more in a transaction that wrote. */
  flush(uid: string): void {
    const stamp = { modifiedBy: uid, modifiedAt: Timestamp.now() };
    for (const { ref, kind, fields } of this.writes()) {
      if (kind === "delete") this.tx.delete(ref);
      else if (kind === "create") {
        this.tx.create(ref, { ...withoutStamps(this.planned.get(ref.path)!), ...stamp });
      } else {
        // Only the changed fields: whoever writes another one keeps it.
        const [first, ...more] = [
          ...fields,
          ...Object.entries(stamp).map(([key, after]): FieldChange => ({ path: [key], after })),
        ].map((field): [FieldPath, unknown] => [
          new FieldPath(...field.path),
          "after" in field ? field.after : FieldValue.delete(),
        ]);
        this.tx.update(ref, first[0], first[1], ...more.flat());
      }
    }
  }

  private remember(ref: DocumentReference, data: Data | null): void {
    this.refs.set(ref.path, ref);
    this.stored.set(ref.path, data);
  }

  private current(path: string): Data | null {
    return (this.planned.has(path) ? this.planned.get(path) : this.stored.get(path)) ?? null;
  }
}

const valueAt = (data: Data, path: readonly string[]): { value?: unknown } => {
  let value: unknown = data;
  for (const key of path) {
    if (!isPlainMap(value) || !hasOwn(value, key)) return {};
    value = value[key];
  }
  return { value };
};

/** A copy with one field set or, without `after`, removed. */
function withField(data: Data, [key, ...rest]: readonly string[], to: { value?: unknown }): Data {
  const copy = { ...data };
  if (rest.length > 0) {
    copy[key] = withField(isPlainMap(copy[key]) ? copy[key] : {}, rest, to);
  } else if ("value" in to) copy[key] = to.value;
  else delete copy[key];
  return copy;
}

const side = (field: FieldChange, name: "before" | "after"): { value?: unknown } =>
  name in field ? { value: field[name] } : {};

const sameSide = (a: { value?: unknown }, b: { value?: unknown }): boolean =>
  "value" in a === "value" in b && sameValue(a.value, b.value);

/** The whole record of a create or delete. */
export function wholeRecord(write: RecordWrite): Data {
  const name = write.kind === "create" ? "after" : "before";
  return Object.fromEntries(write.fields.map((field) => [field.path[0], field[name]]));
}

/**
 * Takes one write back in the draft. False if what it wrote has been edited
 * since; other fields of the record don't matter.
 */
export async function revert(draft: Draft, write: RecordWrite): Promise<boolean> {
  const now = await draft.get(write.ref);
  switch (write.kind) {
    case "create":
      if (!now || !sameValue(withoutStamps(now), wholeRecord(write))) return false;
      draft.put(write.ref, null);
      return true;
    case "delete":
      if (now) return false;
      draft.put(write.ref, wholeRecord(write));
      return true;
    case "update": {
      if (!now) return false;
      const untouched = write.fields.every((field) =>
        sameSide(valueAt(now, field.path), side(field, "after"))
      );
      if (!untouched) return false;
      draft.put(
        write.ref,
        write.fields.reduce(
          (data, field) => withField(data, field.path, side(field, "before")),
          now
        )
      );
      return true;
    }
  }
}
