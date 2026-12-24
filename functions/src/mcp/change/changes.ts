// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The life of a change (ADR-0057): proposed by Claude, applied by a person,
 * perhaps undone. Everything that decides happens inside the transaction
 * that writes.
 */

import * as logger from "firebase-functions/logger";
import {
  DocumentReference,
  Timestamp,
  getFirestore,
  type DocumentData,
  type Transaction,
} from "firebase-admin/firestore";
import {
  isDocId,
  isLive,
  mcpCollections,
  type McpAppliedOperation,
  type McpChangeEntity,
} from "../entities";
import { ToolInputError } from "../query/errors";
import { isPlainMap } from "../query/read";
import { saveInSession, type QuerySession } from "../query/sessions";
import { Draft, revert } from "./draft";
import { OPERATIONS, isOperation } from "./operations";
import { PlanRefusal, say, type Phrase } from "./phrase";
import { shapeOf } from "./schema";
import {
  beginAreas,
  plainJson,
  runBatch,
  type BatchResult,
  type PlannedItem,
  type PlannedOperation,
} from "./run";

export const MAX_OPERATIONS = 100;
const UNDO_MS = 30 * 24 * 60 * 60 * 1000;
/** Firestore's limit is 1 MiB, and the values before and after are all in it. */
const MAX_STORED_BYTES = 800_000;

export type ChangeRef = DocumentReference<McpChangeEntity>;

export interface OpenChange {
  ref: ChangeRef;
  data: McpChangeEntity;
}

/** Expired, or a deploy has changed or removed one of its operations. */
export class ChangeUnusableError extends Error {
  constructor(readonly reason: "expired" | "outdated" | "status" | "final") {
    super("The change can no longer be used");
    this.name = "ChangeUnusableError";
  }
}

/**
 * A proposal ends with its connection, also if deleting it then failed
 * (sessions.ts). An applied change has none any more.
 */
async function usable(
  data: McpChangeEntity,
  get: (ref: DocumentReference) => Promise<DocumentData | undefined>
): Promise<boolean> {
  if (!isLive(data)) return false;
  if (!data.grantRef) return true;
  const grant = await get(data.grantRef);
  return !!grant && !grant.revokedAt;
}

/** Null if there is none (any more). Checks no owner. */
export async function openChange(id: unknown): Promise<OpenChange | null> {
  if (!isDocId(id)) return null;
  const ref = mcpCollections().changes.doc(id);
  const data = (await ref.get()).data();
  return data && (await usable(data, async (r) => (await r.get()).data())) ? { ref, data } : null;
}

const parse = (data: McpChangeEntity): PlannedOperation[] =>
  JSON.parse(data.operations ?? "[]") as PlannedOperation[];

/** The operations a change consists of, whatever became of it. */
export function operationsOf(data: McpChangeEntity): string[] {
  const names = (data.applied ?? parse(data)).map(({ op }) => op);
  // To apply one, its fields must be the same, too. To undo one, they don't matter.
  const usable = data.applied
    ? names.every(isOperation)
    : parse(data).every(({ op, shape }) => isOperation(op) && shape === shapeOf(OPERATIONS[op]));
  if (!usable) throw new ChangeUnusableError("outdated");
  return names;
}

/** One operation that can't be taken back makes that of the whole change. */
export const canUndo = (operations: readonly { op: string }[]): boolean =>
  operations.every(({ op }) => OPERATIONS[op].undo !== false);

const tooLarge = (items: readonly PlannedItem[]): boolean =>
  Buffer.byteLength(plainJson(items.map(({ writes, effects }) => ({ writes, effects })))) >
  MAX_STORED_BYTES;

/** The preview: everything «Anwenden» does, but the writes. */
export function previewChange(
  operations: readonly PlannedOperation[],
  newIds: readonly string[],
  uid: string,
  skip?: ReadonlySet<number>
): Promise<BatchResult> {
  return getFirestore().runTransaction((tx) => runBatch(tx, operations, newIds, uid, skip), {
    readOnly: true,
  });
}

export function newIdsFor(operations: readonly PlannedOperation[]): string[] {
  const { changes } = mcpCollections();
  return operations.map(() => changes.doc().id);
}

export async function saveChange(
  title: string,
  operations: readonly PlannedOperation[],
  newIds: string[],
  batch: BatchResult,
  session: QuerySession
): Promise<string> {
  const json = JSON.stringify(operations);
  if (Buffer.byteLength(json) > MAX_STORED_BYTES || tooLarge(batch.items)) {
    throw new ToolInputError("This is too much for one change. Split it into several.");
  }
  return saveInSession(mcpCollections().changes, session, {
    title,
    subjects: peopleIn([operations, batch.items, aboutPeople(batch)]),
    status: "proposed",
    operations: json,
    newIds,
    applied: null,
    appliedBy: null,
    appliedAt: null,
    undoneBy: null,
    undoneAt: null,
  });
}

/** Everyone a change is about, so that an erasure finds it (ADR-0038). */
function peopleIn(value: unknown): DocumentReference[] {
  const paths = new Set<string>();
  const visit = (v: unknown): void => {
    const path = v instanceof DocumentReference ? v.path : isPlainMap(v) ? v.$ref : null;
    if (typeof path === "string") {
      if (/^users\/[^/]+$/.test(path)) paths.add(path);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (isPlainMap(v)) Object.values(v).forEach(visit);
  };
  visit(value);
  return [...paths].map((path) => getFirestore().doc(path));
}

/**
 * Whom a written record belongs to, though the change itself doesn't name
 * them. What a person's own record refers to is somebody else's.
 */
const aboutPeople = ({ records }: BatchResult) =>
  records.filter(({ ref }) => ref.parent.id !== "users").map(({ data }) => data);

export function planChange(data: McpChangeEntity, uid: string, skip: ReadonlySet<number>) {
  operationsOf(data);
  return previewChange(parse(data), data.newIds, uid, skip);
}

async function readAgain(
  tx: Transaction,
  ref: ChangeRef,
  status: McpChangeEntity["status"]
): Promise<McpChangeEntity> {
  const data = (await tx.get(ref)).data();
  if (!data || !(await usable(data, async (r) => (await tx.get(r)).data())))
    throw new ChangeUnusableError("expired");
  if (data.status !== status) throw new ChangeUnusableError("status");
  operationsOf(data);
  return data;
}

/**
 * The audit trigger logs every record by itself. It can't know that Claude
 * prepared the change, nor who made a deletion. Without the title: Claude
 * wrote it, and the log keeps for years what it holds. For the same reason
 * without the ids of people and badges, which an erasure wouldn't find here.
 */
function logChange(
  tx: Transaction,
  ref: ChangeRef,
  data: McpChangeEntity,
  uid: string,
  step: "applied" | "undone",
  operations: readonly Pick<McpAppliedOperation, "op" | "writes">[]
): void {
  tx.create(getFirestore().collection("audit_log").doc(), {
    collection: "mcpChanges",
    docId: ref.id,
    operation: "update",
    actorUid: uid,
    before: null,
    after: {
      status: step,
      preparedBy: "Claude",
      preparedFor: data.userId.id,
      records: operations.flatMap(({ op, writes }) =>
        writes.map(
          ({ kind, ref: { parent, path } }) =>
            `${op}: ${kind} ${["users", "tokens"].includes(parent.id) ? parent.id : path}`
        )
      ),
    },
    timestamp: Timestamp.now(),
  });
}

/**
 * Applies what was shown. If the result is another one by now, it writes
 * nothing and returns that instead.
 */
export async function applyChange(
  { ref }: OpenChange,
  uid: string,
  skip: ReadonlySet<number>,
  shownFingerprint: string
): Promise<{ applied: true } | { applied: false; batch: BatchResult }> {
  const db = getFirestore();
  const result = await db.runTransaction(async (tx) => {
    const data = await readAgain(tx, ref, "proposed");
    const batch = await runBatch(tx, parse(data), data.newIds, uid, skip);
    if (batch.fingerprint !== shownFingerprint || !batch.applicable) {
      return { applied: false as const, batch };
    }
    if (tooLarge(batch.items)) {
      const problem = say`Das ist zu viel auf einmal. Wähle weniger aus oder lass es aufteilen.`;
      return {
        applied: false as const,
        batch: { ...batch, applicable: false, problems: [problem] },
      };
    }
    const applied = batch.items
      .filter((item) => item.selected && item.writes.length > 0)
      .map(({ index, op, label, writes, effects }): McpAppliedOperation => ({
        index,
        op,
        label,
        writes,
        effects: effects.map((parts) => ({ parts })),
      }));
    batch.commit();
    const now = Timestamp.now();
    tx.update(ref, {
      status: "applied",
      subjects: peopleIn([applied, aboutPeople(batch)]),
      applied,
      appliedBy: db.collection("users").doc(uid),
      appliedAt: now,
      operations: null,
      grantRef: null,
      expiresAt: Timestamp.fromMillis(now.toMillis() + UNDO_MS),
    });
    logChange(tx, ref, data, uid, "applied", applied);
    return { applied: true as const, stored: applied, items: batch.items };
  });
  if (!result.applied) return result;
  await runSteps(ref, result.stored, result.items);
  return { applied: true };
}

/** The change is stored: whatever fails here is said, and stops nothing. */
async function runSteps(
  ref: ChangeRef,
  stored: readonly McpAppliedOperation[],
  items: readonly PlannedItem[]
): Promise<void> {
  const failures = new Map<number, Phrase>();
  for (const { index } of stored) {
    for (const step of items[index].steps) {
      try {
        const failure = await step();
        if (failure) failures.set(index, failure);
      } catch (err) {
        logger.error("A step after an MCP change threw", {
          change: ref.id,
          op: items[index].op,
          error: err instanceof Error ? err.message : String(err),
        });
        failures.set(index, say`Ein Teil ist fehlgeschlagen, wahrscheinlich die Mail.`);
      }
    }
  }
  if (failures.size === 0) return;
  const applied = stored.map((item) => {
    const failure = failures.get(item.index);
    return failure ? { ...item, failure: { parts: failure } } : item;
  });
  // It may have been erased meanwhile (ADR-0038).
  await ref.update({ applied }).catch(() => undefined);
}

/** Puts back the values from before. Refuses (`PlanRefusal`) if it can't. */
export async function undoChange({ ref }: OpenChange, uid: string): Promise<void> {
  const db = getFirestore();
  await db.runTransaction(async (tx) => {
    const data = await readAgain(tx, ref, "applied");
    const applied = data.applied ?? [];
    if (!canUndo(applied)) throw new ChangeUnusableError("final");
    const areas = await beginAreas(
      tx,
      applied.map(({ op }) => OPERATIONS[op].area)
    );
    const draft = new Draft(tx);
    // Backwards: each step then finds what it left behind.
    for (const { writes } of [...applied].reverse()) {
      for (const write of [...writes].reverse()) {
        if (!(await revert(draft, write))) {
          throw new PlanRefusal(say`${write.ref} wurde seither geändert.`);
        }
      }
    }
    const [problem] = await areas.check(draft);
    if (problem) throw new PlanRefusal(problem);
    draft.flush(uid);
    areas.finish();
    tx.update(ref, {
      status: "undone",
      undoneBy: db.collection("users").doc(uid),
      undoneAt: Timestamp.now(),
    });
    logChange(tx, ref, data, uid, "undone", applied);
  });
}
