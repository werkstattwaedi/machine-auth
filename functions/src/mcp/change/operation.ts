// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What an operation is (ADR-0057), and what its plan gets to work with.
 */

import type {
  CollectionReference,
  DocumentReference,
  Timestamp,
  Transaction,
} from "firebase-admin/firestore";
import { z } from "zod";
import type { McpChangePreview } from "@oww/shared";
import type { WriteCapability } from "../capabilities";
import type { CollectionName } from "../query/fields";
import type { Data, Draft } from "./draft";
import { refuse, type Phrase } from "./phrase";

/** How operations store a record: a handle would die with its session. */
export interface StoredRef {
  $ref: string;
}

/**
 * A handle, or the label of a record this change creates. Marks the handle, so
 * that one in any other field is noticed.
 */
export const recordInput = (what: string) =>
  z
    .union([
      z
        .string()
        .max(300)
        .transform((handle) => ({ handle })),
      z.strictObject({ new: z.string().max(40) }),
    ])
    .describe(`Handle of ${what}, or {"new": label} for one that this change creates.`);

export interface PlanContext {
  draft: Draft;
  /** Who applies it, or looks at the preview. */
  uid: string;
  /**
   * For stamps such as "granted at". Written as it is, it doesn't count as a
   * change of the result; anything computed from it does, so round that to a day.
   */
  now: Timestamp;
  /** The record behind a handle or label. Refuses if there is none (any more). */
  load(value: unknown, collection: CollectionName): Promise<{ ref: DocumentReference; data: Data }>;
  /**
   * The new record of this operation. It has one id from proposal to undo. An
   * operation that creates several gives each a key of its own.
   */
  create(collection: CollectionReference, key?: string): Promise<DocumentReference>;
  /**
   * What can't be part of the transaction, such as a mail: runs once, after
   * the change is stored. Returns what went wrong; it must not throw for that.
   */
  after(step: () => Promise<Phrase | null>, mails?: number): void;
}

export interface Description {
  /** What it leads to that the changed fields don't show. */
  effects: Phrase[];
  preview?: McpChangePreview;
}

/**
 * Runs once every operation is planned, and is about the whole change: compare
 * `draft.before` with `draft.get`, so that it says nothing another operation
 * has made untrue. It neither writes nor refuses.
 */
export type Describe = () => Promise<Description>;

const NOTHING_TO_SAY: Description = { effects: [] };
export const undescribed: Describe = async () => NOTHING_TO_SAY;

export interface Operation {
  name: string;
  area: AreaName;
  /** Needed to propose and, by whoever applies it, to apply. */
  capability: WriteCapability;
  /** For Claude. */
  description: string;
  /** For the person, e.g. «Gruss ändern». */
  label(input: never): string;
  input: z.ZodObject;
  /** What it did has left the house, such as a bill: nothing here takes it back. */
  undo?: false;
  /** What it leads to says it all; the records are details. */
  recordsAreDetails?: true;
  plan(ctx: PlanContext, input: never): Promise<Describe>;
}

/** Ties `plan` to the type of `input`, which the list of all can't. */
export function operation<S extends z.ZodObject>(
  definition: Omit<Operation, "input" | "plan" | "label"> & {
    input: S;
    label(input: z.infer<S>): string;
    plan(ctx: PlanContext, input: z.infer<S>): Promise<Describe>;
  }
): Operation {
  return definition as unknown as Operation;
}

export const AREA_NAMES = [
  "greetings",
  "memberships",
  "permissions",
  "badges",
  "inventory",
  "visits",
  "bills",
] as const;
export type AreaName = (typeof AREA_NAMES)[number];

export interface Area {
  /** For Claude: what the operations have in common. */
  description: string;
  /** What Claude needs to know and can't query. */
  current?(): Promise<unknown>;
  /**
   * First in every transaction; it may read. What it returns runs with the
   * writes.
   */
  begin?(tx: Transaction): Promise<() => void>;
  /** What must hold for the records afterwards, for apply and undo alike. */
  check?(draft: Draft): Promise<Phrase[]>;
}

export async function mustExist(
  draft: Draft,
  ref: DocumentReference
): Promise<{ ref: DocumentReference; data: Data }> {
  const data = await draft.get(ref);
  if (!data) throw refuse`Diesen Eintrag gibt es nicht mehr.`;
  return { ref, data };
}
