// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Contract of paying on Wallee's payment page from a person's own device
 * (payment method "wallee_web", ADR-0056), shared by the checkout web app
 * and the functions: the references that lead a payment back to its visit
 * or bill, the callables, and which open bills can be paid this way.
 */

import { isOpenBill, type OpenBillFields } from "./bill-document"
import type { CheckoutSummary } from "./checkout-summary"
import type { ClosePersonInput } from "./close-request"
import type { TerminalReferenceEnv } from "./terminal-payment"

// ── References ───────────────────────────────────────────────────────────

/** What an online payment pays: a visit still open, or an existing bill. */
export type WebPaymentTarget = "visit" | "bill"

export interface WebPaymentReference {
  /** Same letters as at the terminal: environments may share a space. */
  env: TerminalReferenceEnv
  target: WebPaymentTarget
  /** The checkout's or the bill's document id. */
  id: string
  attempt: number
}

const TARGET_SEGMENT: Readonly<Record<WebPaymentTarget, string>> = {
  visit: "web",
  bill: "bill",
}

// Four parts where a terminal reference has three, so neither parser ever
// accepts the other's. At most 54 characters; Wallee takes 100.
const ID_PATTERN = "[A-Za-z0-9]{1,40}"
const WEB_REFERENCE_PATTERN = new RegExp(
  `^([PS])-(web|bill)-(${ID_PATTERN})-([1-9][0-9]{0,5})$`
)

/** Whether a document id fits into a payment reference. */
export function isPaymentReferenceId(id: string): boolean {
  return new RegExp(`^${ID_PATTERN}$`).test(id)
}

/** `{P|S}-web-{checkoutId}-{n}` or `{P|S}-bill-{billId}-{n}`. */
export function formatWebPaymentReference(ref: WebPaymentReference): string {
  const value = `${ref.env}-${TARGET_SEGMENT[ref.target]}-${ref.id}-${ref.attempt}`
  if (!WEB_REFERENCE_PATTERN.test(value)) {
    throw new Error(`not usable as a web payment reference: ${value}`)
  }
  return value
}

/** Null when the string isn't a reference of ours for an online payment. */
export function parseWebPaymentReference(
  value: string | null | undefined
): WebPaymentReference | null {
  const m = WEB_REFERENCE_PATTERN.exec((value ?? "").trim())
  if (!m) return null
  return {
    env: m[1] as TerminalReferenceEnv,
    target: m[2] === TARGET_SEGMENT.bill ? "bill" : "visit",
    id: m[3],
    attempt: Number(m[4]),
  }
}

// ── Return addresses ─────────────────────────────────────────────────────

/**
 * Where Wallee sends the person back to, whatever the result: the page asks
 * the server (`checkWebPayment`) and never believes the address. Paths of
 * the checkout app; the server puts its own domain in front.
 */
export const VISIT_PAYMENT_RETURN_PATH = "/checkout?payment=return"

export function billPaymentReturnPath(billId: string): string {
  return `/account/bills?paid=${encodeURIComponent(billId)}`
}

// ── Attempts ─────────────────────────────────────────────────────────────

/** The parts of a stored attempt that say when its page was handed out. */
export interface OpenedWebAttempt {
  createdAt: { toMillis(): number }
  /** Set when the person was sent back to this attempt's page later. */
  openedAt?: { toMillis(): number }
}

/**
 * The attempt whose page was handed out last. Not always the newest: going
 * back to what an earlier attempt priced continues that one.
 */
export function lastOpenedWebAttempt<T extends OpenedWebAttempt>(
  attempts: Readonly<Record<string, T>> | undefined
): [string, T] | undefined {
  const openedMs = (a: T) => (a.openedAt ?? a.createdAt).toMillis()
  return Object.entries(attempts ?? {}).sort(
    ([n, a], [m, b]) => openedMs(b) - openedMs(a) || Number(m) - Number(n)
  )[0]
}

// ── Callables (billingCall) ──────────────────────────────────────────────

/** `prepareWebPayment`: the input of a close, priced on the server. */
export interface PrepareWebPaymentRequest {
  checkoutId: string
  persons: ClosePersonInput[]
  summary: CheckoutSummary
}

/** `prepareBillPayment` */
export interface PrepareBillPaymentRequest {
  billId: string
}

/**
 * Answer of both: go to Wallee's page, or an earlier attempt already paid. For
 * a visit that includes one only approved so far; `checkWebPayment` tells.
 */
export type PrepareOnlinePaymentResponse =
  | { status: "redirect"; paymentUrl: string }
  | { status: "paid" }

/** `checkWebPayment` */
export type CheckWebPaymentRequest = { checkoutId: string } | { billId: string }

/**
 * - `paid`: settled, the visit is closed or the bill is paid.
 * - `approved`: the person is done. Wallee is still capturing the money; until
 *   then a visit awaits payment and has no bill, and an open bill stays open.
 * - `pending`: Wallee has no answer yet, or a person has to look at it.
 * - `failed`: declined, cancelled or timed out; nothing was charged.
 * - `none`: no online payment was ever started.
 */
export type WebPaymentStatus = "paid" | "approved" | "pending" | "failed" | "none"

export interface CheckWebPaymentResponse {
  status: WebPaymentStatus
  /** CHF, what the attempt answered for charges. */
  amount?: number
  /** Visit only: where the Quittung goes. */
  payerEmail?: string
  /**
   * Visit only: the donation including a round-up, as priced. It lives only
   * in the page's memory, which the way to Wallee and back clears.
   */
  tip?: number
}

// ── Open bills ───────────────────────────────────────────────────────────

export interface OnlinePayableBillFields extends OpenBillFields {
  amount: number
  /** A Firestore timestamp of either SDK; null until the server set it. */
  created?: { toMillis(): number } | null
}

/**
 * - `payable`: can be paid online now.
 * - `not-reconciled`: due, but newer than the last imported bank statement —
 *   it may already be paid by bank transfer without us knowing.
 * - `twint-not-reconciled`: due, but the person may have paid it by TWINT
 *   through RaiseNow, which no bank statement shows.
 * - `not-due`: nothing to pay on this bill itself (paid, cancelled, free, or
 *   charged by a Sammelrechnung).
 */
export type BillOnlinePayability =
  | "payable"
  | "not-reconciled"
  | "twint-not-reconciled"
  | "not-due"

/**
 * Whether an open bill can be paid online. `reconciledUntilMs` is
 * `config/paymentImport.reconciledUntil`; null when no statement was ever
 * imported, and then no bill is payable. Whose bill it is, is the caller's
 * check.
 *
 * A RaiseNow bill is never payable: only the RaiseNow import knows whether it
 * was paid, and that file names no period it covers. It becomes payable when
 * its method is changed to the invoice, after the last RaiseNow import
 * (`docs/plans/wallee-online.md`). The same goes for a bill from before
 * ADR-0052, whose method only its checkout knows, until the backfill.
 */
export function billOnlinePayability(
  bill: OnlinePayableBillFields,
  reconciledUntilMs: number | null
): BillOnlinePayability {
  if (!isOpenBill(bill) || !(bill.amount > 0)) return "not-due"
  if (bill.paymentMethod === "raisenow" || bill.paymentMethod === undefined) {
    return "twint-not-reconciled"
  }
  const createdMs = bill.created?.toMillis()
  if (createdMs === undefined || reconciledUntilMs === null) return "not-reconciled"
  return createdMs < reconciledUntilMs ? "payable" : "not-reconciled"
}
