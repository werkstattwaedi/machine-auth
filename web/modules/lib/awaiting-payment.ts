// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { approvedPayment } from "@oww/shared"
import type { CheckoutDoc } from "./firestore-entities"

/**
 * CHF approved for a checkout awaiting payment (#812). Such a checkout has no
 * `summary` yet; the approved attempt holds what was priced. Null for any
 * other checkout.
 */
export function awaitingPaymentAmount(
  checkout: Pick<
    CheckoutDoc,
    "status" | "terminalApproval" | "terminalAttempts" | "webApproval" | "webAttempts"
  >,
): number | null {
  return approvedPayment(checkout)?.attempt?.amount ?? null
}
