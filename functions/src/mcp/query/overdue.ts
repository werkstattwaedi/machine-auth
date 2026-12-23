// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The bills people owe for too long, for the tool `overdue_bills`. */

import { MAX_ROWS, type QuerySpec, type RunOptions } from "./read";

/** Every bill counts for the total, so it reads past the row limit. */
export const OVERDUE_RUN: RunOptions = { all: true, readLimit: 1000 };

export function overdueQuery(createdAfter?: string): QuerySpec {
  return {
    collection: "bills",
    filters: [
      { field: "_synthetic.status", op: "==", value: "overdue" },
      ...(createdAfter ? [{ field: "created", op: ">" as const, value: createdAfter }] : []),
    ],
    sort: { field: "created", direction: "asc" },
    fields: ["_synthetic.number", "amount", "created", "userId", "_synthetic.days_since_issue"],
    limit: MAX_ROWS,
  };
}
