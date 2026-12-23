// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { isCollectedBeleg, type BillDocumentFields } from "./bill-document"

/**
 * Derived payment state of a bill. Shared, so "overdue" means the same in
 * the admin app and in the MCP queries (ADR-0055).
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

/** What the rule reads; the timestamp is either Firestore SDK's. */
export type BillStatusFields = Pick<BillDocumentFields, "kind" | "paymentMethod"> & {
  created?: { toMillis(): number } | null
  paidAt?: unknown
  cancelledAt?: unknown
}

export function billStatus(bill: BillStatusFields, nowMs: number): BillStatus {
  if (bill.cancelledAt) return "cancelled"
  if (isCollectedBeleg(bill)) return "beleg"
  if (bill.paidAt) return "paid"
  const createdMs = bill.created?.toMillis() ?? nowMs
  return nowMs - createdMs > OVERDUE_AFTER_DAYS * DAY_MS ? "overdue" : "open"
}
