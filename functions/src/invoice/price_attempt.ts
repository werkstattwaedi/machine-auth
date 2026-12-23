// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Pricing an open visit into an attempt to pay it through Wallee: the first
 * half of what the terminal (ADR-0051) and the payment page (ADR-0056)
 * share. The other half, closing the visit with it, is
 * `attempt_settlement.ts`.
 */

import { HttpsError } from "firebase-functions/v2/https";
import { Timestamp, type Transaction } from "firebase-admin/firestore";
import type {
  BillingAddress,
  CheckoutEntity,
  CheckoutItemEntity,
  CheckoutSummaryEntity,
  TerminalAttemptEntity,
} from "../types/firestore_entities";
import {
  payerFromPersons,
  priceOpenCheckout,
  type ResolvedExistingClose,
} from "./close_checkout_and_get_payment";
import { sessionsOfVisit } from "../checkout/machine_time";
import { personsKey } from "./attempt_settlement";

/**
 * `details.reason` of the refusal when the checkout already closed — most
 * often because Wallee settled a payment the screen lost track of. The
 * client then shows the payment as done instead of an error.
 */
export const CHECKOUT_CLOSED_REASON = "checkout-closed";

/** The attempt the kiosk reported approved, if it is still on the checkout. */
export function approvedAttempt(checkout: CheckoutEntity): TerminalAttemptEntity | null {
  const n = checkout.terminalApproval?.attempt;
  return n === undefined ? null : checkout.terminalAttempts?.[String(n)] ?? null;
}

/** Refuses a new payment for a visit that isn't open any more. */
export function assertCheckoutOpen(checkout: CheckoutEntity): void {
  if (checkout.status === "open") return;
  // Awaiting payment: the terminal approved, so the kiosk shows it as
  // paid like a confirmed one (KIO-26). It has no summary yet; the
  // approved attempt holds what was priced.
  const approved = checkout.status === "awaiting_payment" ? approvedAttempt(checkout) : null;
  const paidAtTerminal = checkout.paymentMethod === "wallee_terminal" || approved !== null;
  throw new HttpsError("failed-precondition", "Dieser Besuch ist bereits abgeschlossen.", {
    reason: CHECKOUT_CLOSED_REASON,
    paidAtTerminal,
    ...(checkout.paymentMethod === "wallee_web" ? { paidOnline: true } : {}),
    // For the paid screen, which may not have priced an attempt yet.
    ...(paidAtTerminal
      ? {
        amount: approved?.amount ?? checkout.summary?.totalPrice ?? null,
        payerEmail:
          payerFromPersons(approved?.persons ?? checkout.persons ?? [])?.email ?? null,
      }
      : {}),
  });
}

/** An attempt before it has its reference. */
export type PricedAttempt = Omit<TerminalAttemptEntity, "reference">;

/**
 * Prices the visit exactly like the close it later becomes and snapshots
 * what it priced. Reads only, inside the caller's transaction.
 */
export async function priceAttempt(
  tx: Transaction,
  resolved: ResolvedExistingClose,
  checkout: CheckoutEntity,
  clientSummary: CheckoutSummaryEntity | undefined,
  preparedBy: string,
): Promise<{ priced: PricedAttempt; billingAddressToSave: BillingAddress | null }> {
  const { summary, itemDocs, billingAddressToSave } =
    await priceOpenCheckout(tx, resolved, checkout, clientSummary);
  // A free visit has nothing to charge: it closes with "Abschliessen".
  if (summary.totalPrice <= 0) {
    throw new HttpsError("failed-precondition", "Für diesen Besuch ist nichts zu bezahlen.");
  }

  // Which machine sessions the visit holds now, by row: one uploaded later
  // lands on the same rows, and only the priced ones are paid.
  const items: Record<string, CheckoutItemEntity> = {};
  const machineUsageIds: Record<string, string[]> = {};
  for (const doc of itemDocs) {
    const item = doc.data() as CheckoutItemEntity;
    items[doc.id] = item;
  }
  for (const session of (await tx.get(sessionsOfVisit(resolved.checkoutRef))).docs) {
    (machineUsageIds[session.get("checkoutItemRef").id] ??= []).push(session.id);
  }
  return {
    priced: {
      amount: summary.totalPrice,
      usageType: resolved.visitUsageType,
      persons: resolved.persons,
      summary,
      items,
      machineUsageIds,
      checkoutPersonsKey: personsKey(checkout.persons),
      preparedBy,
      createdAt: Timestamp.now(),
    },
    billingAddressToSave,
  };
}

/**
 * Saved with the attempt: the bill Wallee's confirmation mints later reads
 * the address from the user doc (MEM-5).
 */
export function saveBillingAddress(
  tx: Transaction,
  checkout: CheckoutEntity,
  address: BillingAddress | null,
): void {
  if (address && checkout.userId) tx.update(checkout.userId, { billingAddress: address });
}
