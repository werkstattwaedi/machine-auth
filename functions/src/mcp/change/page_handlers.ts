// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** `authCall` methods of the page that shows, applies and undoes a change (ADR-0057). */

import * as logger from "firebase-functions/logger";
import type { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import type { McpChange } from "@oww/shared";
import {
  pageError,
  requirePageAccount,
  requirePageCapability,
  type AccountAccess,
} from "../capabilities";
import type { McpChangeEntity } from "../entities";
import type { McpChangeMethod, McpHandlers } from "../types";
import {
  ChangeUnusableError,
  MAX_OPERATIONS,
  applyChange,
  canUndo,
  openChange,
  operationsOf,
  planChange,
  undoChange,
  type OpenChange,
} from "./changes";
import { OPERATIONS } from "./operations";
import { PlanRefusal, type Phrase } from "./phrase";
import { itemsForPage, namesOf } from "./render";
import type { BatchResult } from "./run";

const EXPIRED = "Dieser Link ist abgelaufen oder ungültig.";
const MESSAGES: Record<ChangeUnusableError["reason"], string> = {
  expired: EXPIRED,
  outdated: "Diese Änderung gibt es so nicht mehr. Lass Claude sie neu vorbereiten.",
  status: "Das ist schon geschehen. Lade die Seite neu.",
  final: "Diese Änderung lässt sich nicht rückgängig machen.",
};

/** Our own errors as answers. */
async function answered<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ChangeUnusableError) {
      if (err.reason === "expired") throw pageError("not-found", EXPIRED, "expired");
      throw new HttpsError("failed-precondition", MESSAGES[err.reason]);
    }
    throw err;
  }
}

const checkFor =
  (access: AccountAccess) =>
  (...args: Parameters<typeof requirePageCapability> extends [unknown, ...infer R] ? R : never) =>
    requirePageCapability(access, ...args);

/**
 * Whoever may make the change may see and apply it, not only who had it
 * prepared: it is their own right that counts.
 */
async function open(id: unknown, access: AccountAccess): Promise<OpenChange> {
  const change = await openChange(id);
  if (!change) throw new ChangeUnusableError("expired");
  for (const op of operationsOf(change.data)) {
    requirePageCapability(access, OPERATIONS[op].capability, []);
  }
  return change;
}

function skipped(value: unknown): Set<number> {
  const isIndex = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length > MAX_OPERATIONS || !value.every(isIndex)) {
    throw new HttpsError("invalid-argument", "Diese Auswahl ist ungültig.");
  }
  return new Set(value);
}

const ms = (at: Timestamp | null) => at?.toMillis() ?? null;

async function changePage(
  { ref, data }: { ref: OpenChange["ref"]; data: McpChangeEntity },
  access: AccountAccess,
  /** Null once applied. */
  batch: BatchResult | null,
  problems: readonly Phrase[] = batch?.problems ?? []
): Promise<McpChange> {
  const check = checkFor(access);
  const items =
    batch?.items ??
    (data.applied ?? []).map((item) => ({
      ...item,
      effects: item.effects.map(({ parts }) => parts),
      problem: item.failure?.parts ?? null,
    }));
  const people = [data.appliedBy, data.undoneBy].flatMap((person) => (person ? [person.path] : []));
  const names = await namesOf(people, [], check);
  const nameOf = (person: typeof data.appliedBy) =>
    person ? (names.get(person.path) ?? null) : null;
  return {
    changeId: ref.id,
    title: data.title,
    status: data.status,
    ...(await itemsForPage(items, problems, check)),
    applicable: batch?.applicable ?? false,
    canUndo: canUndo(batch ? batch.items.filter((item) => item.selected) : items),
    fingerprint: batch?.fingerprint ?? null,
    appliedBy: nameOf(data.appliedBy),
    appliedAtMs: ms(data.appliedAt),
    undoneBy: nameOf(data.undoneBy),
    undoneAtMs: ms(data.undoneAt),
    expiresAtMs: data.expiresAt.toMillis(),
  };
}

/** As it is now, after something has happened to it. */
async function reopened(change: OpenChange, access: AccountAccess): Promise<McpChange> {
  return changePage(await open(change.ref.id, access), access, null);
}

export const mcpChangeHandlers: McpHandlers<McpChangeMethod> = {
  async mcpGetChange(request) {
    const access = await requirePageAccount(request);
    const skip = skipped(request.data?.skip);
    return answered(async () => {
      const change = await open(request.data?.changeId, access);
      const { data } = change;
      const batch = data.status === "proposed" ? await planChange(data, access.uid, skip) : null;
      return changePage(change, access, batch);
    });
  },

  async mcpApplyChange(request) {
    const access = await requirePageAccount(request);
    const { changeId, skip, fingerprint } = request.data ?? {};
    const skips = skipped(skip);
    return answered(async () => {
      const change = await open(changeId, access);
      const result = await applyChange(change, access.uid, skips, String(fingerprint));
      if (!result.applied) {
        return { ...(await changePage(change, access, result.batch)), outdated: true };
      }
      logger.info("MCP change applied", { change: change.ref.id, uid: access.uid });
      return reopened(change, access);
    });
  },

  async mcpUndoChange(request) {
    const access = await requirePageAccount(request);
    return answered(async () => {
      const change = await open(request.data?.changeId, access);
      try {
        await undoChange(change, access.uid);
      } catch (err) {
        if (!(err instanceof PlanRefusal)) throw err;
        // Part of the page and no error: errors get logged, and this has names.
        return changePage(change, access, null, [err.phrase]);
      }
      logger.info("MCP change undone", { change: change.ref.id, uid: access.uid });
      return reopened(change, access);
    });
  },
};
