// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { billStatus } from "@oww/shared"
import type { BillDoc } from "@modules/lib/firestore-entities"

export interface BillTotals {
  openAmount: number
  overdueAmount: number
  openCount: number
  /** Paid amount within the current calendar month (by paidAt). */
  paidThisMonthAmount: number
}

/** Start of the calendar month `nowMs` falls in, local time. */
export function monthStartMs(nowMs: number): number {
  const now = new Date(nowMs)
  return new Date(now.getFullYear(), now.getMonth(), 1).getTime()
}

export function billTotals(
  bills: Pick<BillDoc, "paidAt" | "created" | "kind" | "paymentMethod" | "amount" | "cancelledAt">[],

  nowMs: number,
): BillTotals {
  const monthStart = monthStartMs(nowMs)
  const totals: BillTotals = {
    openAmount: 0,
    overdueAmount: 0,
    openCount: 0,
    paidThisMonthAmount: 0,
  }
  for (const bill of bills) {
    const status = billStatus(bill, nowMs)
    if (status === "open" || status === "overdue") {
      totals.openAmount += bill.amount ?? 0
      totals.openCount += 1
      if (status === "overdue") totals.overdueAmount += bill.amount ?? 0
    } else if (status === "paid" && bill.paidAt) {
      if (bill.paidAt.toMillis() >= monthStart) {
        totals.paidThisMonthAmount += bill.amount ?? 0
      }
    }
  }
  return totals
}
