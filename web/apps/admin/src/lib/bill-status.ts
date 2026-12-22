// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { isCollectedBeleg } from "@oww/shared"
import type { BillDoc } from "@modules/lib/firestore-entities"

/**
 * Derived payment state of a bill for the Rechnungen workspace.
 *
 * - "beleg": a Beleg for the Sammelrechnung — never payable on its own,
 *   the payment books against the aggregated monthly invoice. A Beleg paid
 *   during the checkout (TWINT) or a CHF 0 one is paid/open like a bill.
 * - "overdue": unpaid invoice older than {@link OVERDUE_AFTER_DAYS}. Bills
 *   carry no explicit due date; the invoice PDF asks for payment within
 *   30 days of issue, so created + 30d is the due date.
 * - "cancelled": voided by an admin (ADR-0042) — never payable, never
 *   counted; the corrected re-issue is its own bill.
 */
export type BillStatus = "paid" | "open" | "overdue" | "beleg" | "cancelled"

export const OVERDUE_AFTER_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

export function billStatus(
  bill: Pick<BillDoc, "paidAt" | "created" | "kind" | "paymentMethod" | "cancelledAt">,
  nowMs: number,
): BillStatus {
  if (bill.cancelledAt) return "cancelled"
  if (isCollectedBeleg(bill)) return "beleg"
  if (bill.paidAt) return "paid"
  const createdMs = bill.created?.toMillis() ?? nowMs
  return nowMs - createdMs > OVERDUE_AFTER_DAYS * DAY_MS ? "overdue" : "open"
}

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
