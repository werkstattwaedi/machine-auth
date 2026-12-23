// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The bills people owe for too long: the one query with a computed column,
 * used by the tool `overdue_bills` and by pages.
 */

import type { DocumentSnapshot, Timestamp } from "firebase-admin/firestore";
import { MAX_ROWS, type QuerySpec, type RunOptions } from "./read";

/** Every bill counts for the total, so it reads past the row limit. */
export const OVERDUE_RUN: RunOptions = { all: true, readLimit: 1000 };

export function overdueQuery(createdAfter?: string): QuerySpec {
  return {
    collection: "bills",
    filters: [
      { field: "status", op: "==", value: "overdue" },
      ...(createdAfter ? [{ field: "created", op: ">" as const, value: createdAfter }] : []),
    ],
    sort: { field: "created", direction: "asc" },
    fields: ["number", "amount", "created", "userId"],
    limit: MAX_ROWS,
  };
}

export const DAYS_SINCE_ISSUE = {
  name: "days_since_issue",
  label: "Tage seit Rechnung",
  type: "number",
} as const;

export function daysSinceIssue(doc: DocumentSnapshot, nowMs: number): number {
  return Math.floor((nowMs - (doc.get("created") as Timestamp).toMillis()) / 86_400_000);
}
