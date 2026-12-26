// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What was approved for a visit awaiting payment: at the terminal (#812) or
 * on Wallee's payment page (ADR-0056). Such a visit has no summary and no
 * `closedAt` yet; the approved attempt and its report stand in for them.
 */

/** Which Wallee integration took the payment. */
export type PaymentChannel = "terminal" | "web"

export interface ApprovableCheckout<P, T, W> {
  status?: string
  terminalApproval?: P | null
  terminalAttempts?: Readonly<Record<string, T>> | null
  webApproval?: P | null
  webAttempts?: Readonly<Record<string, W>> | null
}

export interface ApprovedPayment<P, A> {
  channel: PaymentChannel
  approval: P
  /** Null only after a hand edit. */
  attempt: A | null
}

/** Null for a visit that isn't awaiting payment. */
export function approvedPayment<P extends { attempt: number }, T, W>(
  checkout: ApprovableCheckout<P, T, W>
): ApprovedPayment<P, T | W> | null {
  if (checkout.status !== "awaiting_payment") return null
  const of = <A>(
    channel: PaymentChannel,
    approval: P | null | undefined,
    attempts: Readonly<Record<string, A>> | null | undefined
  ): ApprovedPayment<P, A> | null =>
    approval
      ? { channel, approval, attempt: attempts?.[String(approval.attempt)] ?? null }
      : null
  return (
    of("terminal", checkout.terminalApproval, checkout.terminalAttempts) ??
    of("web", checkout.webApproval, checkout.webAttempts)
  )
}
