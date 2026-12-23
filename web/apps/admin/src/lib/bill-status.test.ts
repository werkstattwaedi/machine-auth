// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, it, expect } from "vitest"
import { Timestamp } from "firebase/firestore"
import { billTotals } from "./bill-status"

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse("2026-07-05T12:00:00Z")

function bill(overrides: {
  createdDaysAgo?: number
  paidDaysAgo?: number | null
  kind?: "invoice" | "beleg"
  amount?: number
  cancelled?: boolean
}) {
  return {
    created: Timestamp.fromMillis(NOW - (overrides.createdDaysAgo ?? 0) * DAY),
    paidAt:
      overrides.paidDaysAgo != null
        ? Timestamp.fromMillis(NOW - overrides.paidDaysAgo * DAY)
        : null,
    kind: overrides.kind,
    amount: overrides.amount ?? 100,
    cancelledAt: overrides.cancelled ? Timestamp.fromMillis(NOW - DAY) : null,
  }
}

describe("billTotals", () => {
  it("sums open/overdue and current-month paid amounts", () => {
    const totals = billTotals(
      [
        bill({ createdDaysAgo: 5, amount: 60 }), // open
        bill({ createdDaysAgo: 45, amount: 84 }), // overdue
        bill({ createdDaysAgo: 45, paidDaysAgo: 2, amount: 40 }), // paid Jul
        bill({ createdDaysAgo: 90, paidDaysAgo: 40, amount: 500 }), // paid May
        bill({ createdDaysAgo: 90, kind: "beleg", amount: 20 }), // beleg
        bill({ createdDaysAgo: 5, amount: 999, cancelled: true }), // storniert — never counted
        bill({ createdDaysAgo: 5, paidDaysAgo: 1, amount: 999, cancelled: true }),
      ],

      NOW,
    )
    expect(totals.openAmount).toBe(144)
    expect(totals.overdueAmount).toBe(84)
    expect(totals.openCount).toBe(2)
    expect(totals.paidThisMonthAmount).toBe(40)
  })
})
