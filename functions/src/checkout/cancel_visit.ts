// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Callable (`billingCall`): "Besuch stornieren" (CHK-57, CHK-58, #872) — a
 * person cancels their own open visit while nothing is recorded on it.
 *
 * The checkout stays as `status: "cancelled"`. Unlike an admin correction
 * (ADR-0042) it never closed: no bill, no `closedAt`, and no
 * `statsFlushedAt`, whose explicit null would queue it for the statistics
 * export. The retention trim ages it by `created` instead.
 */

import * as logger from "firebase-functions/logger";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import {
  FieldValue,
  Timestamp,
  getFirestore,
  type DocumentReference,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { businessDayStart } from "@oww/shared";
import type { CheckoutEntity } from "../types/firestore_entities";
import {
  assertCheckoutPrincipal,
  effectiveUid,
  isAnonymousCaller,
} from "../invoice/close_checkout_and_get_payment";
import { APPROVAL_REPORT_WINDOW_MS } from "../invoice/terminal_payment";

export interface CancelVisitRequest {
  checkoutId?: string;
}

export interface CancelVisitResponse {
  cancelled: true;
}

/** `details.reason` of a refusal, for the client to tell them apart. */
export type CancelRefusal =
  | "not-open"
  | "has-costs"
  | "machine-running"
  | "payment-pending";

const REFUSAL_MESSAGES: Record<CancelRefusal, string> = {
  "not-open": "Dieser Besuch ist nicht mehr offen.",
  "has-costs":
    "Auf deinem Besuch ist schon Material oder Maschinenzeit erfasst. " +
    "Das Team vor Ort hilft dir weiter.",
  "machine-running":
    "Mit deinem Badge ist noch eine Maschine in Betrieb. Beende sie zuerst " +
    "am Maschinenterminal.",
  "payment-pending":
    "Für diesen Besuch läuft noch eine Zahlung am Terminal. Bitte versuche " +
    "es in ein paar Minuten nochmals.",
};

function refuse(reason: CancelRefusal): never {
  throw new HttpsError("failed-precondition", REFUSAL_MESSAGES[reason], { reason });
}

/**
 * Whether the terminal may still be charging an attempt. Attempts stay on
 * an open checkout after a declined or aborted payment, so their mere
 * presence can't block the cancellation for good; after the window in which
 * the kiosk could report an approval, nobody is at the terminal any more.
 * Money that arrives even later raises the alert for a payment on a checkout
 * that is no longer open (`settleTransaction`). Pure.
 */
export function hasPendingTerminalAttempt(
  checkout: Pick<CheckoutEntity, "terminalAttempts">,
  nowMs: number,
): boolean {
  return Object.values(checkout.terminalAttempts ?? {}).some(
    (a) => nowMs - a.createdAt.toMillis() <= APPROVAL_REPORT_WINDOW_MS,
  );
}

/**
 * Machine sessions linked to the checkout, whether or not their row still
 * exists: the rules let the owner delete a machine row, and the time on it
 * was used all the same. Covers every item path under the checkout.
 */
function linkedUsageQuery(db: Firestore, checkoutRef: DocumentReference) {
  return db
    .collection("usage_machine")
    .where("checkoutItemRef", ">", checkoutRef)
    .where("checkoutItemRef", "<", checkoutRef.collection("items").doc("\uf8ff"))
    .limit(1);
}

/**
 * Whether a machine session of the person seems to be running. Nothing in
 * Firestore says so directly — a terminal reports a session only once it
 * ends — but it authenticates the badge first: a completed authentication of
 * today that no usage record refers to is a session that hasn't ended.
 *
 * An approximation in both directions. A badge let in without a session
 * following (a takeover that was declined) blocks until the business day
 * ends; a second session the terminal starts from its cache (MAC-3) reuses
 * an authentication that already has a record and is missed. The latter
 * costs nothing: its upload opens a new checkout.
 */
async function hasRunningMachineSession(
  tx: Transaction,
  db: Firestore,
  userRef: DocumentReference,
  now: Date,
): Promise<boolean> {
  const tokens = await tx.get(db.collection("tokens").where("userId", "==", userRef));
  const since = Timestamp.fromDate(businessDayStart(now));
  for (const token of tokens.docs) {
    const auths = await tx.get(
      db
        .collection("authentications")
        .where("tokenId", "==", token.ref)
        .where("inProgressAuth", "==", null)
        .where("created", ">=", since)
        .orderBy("created", "desc"),
    );
    for (const auth of auths.docs) {
      const usage = await tx.get(
        db.collection("usage_machine").where("authenticationId", "==", auth.ref).limit(1),
      );
      if (usage.empty) return true;
    }
  }
  return false;
}

export const cancelVisitHandler = async (
  request: CallableRequest<CancelVisitRequest>,
): Promise<CancelVisitResponse> => {
  const checkoutId = request.data?.checkoutId;
  if (typeof checkoutId !== "string" || !checkoutId || checkoutId.includes("/")) {
    throw new HttpsError("invalid-argument", "checkoutId is required");
  }
  const callerUid = effectiveUid(request);
  if (!callerUid) {
    throw new HttpsError("unauthenticated", "Sign-in required");
  }
  const isAnonymous = isAnonymousCaller(request);

  const db = getFirestore();
  const checkoutRef = db.collection("checkouts").doc(checkoutId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(checkoutRef);
    if (!snap.exists) {
      throw new HttpsError("not-found", `Checkout ${checkoutId} not found`);
    }
    const checkout = snap.data() as CheckoutEntity;
    assertCheckoutPrincipal(checkout, callerUid, isAnonymous);
    // A guest starts over instead ("Von vorne beginnen"); their checkout has
    // no account the cancelled visit would belong to.
    if (!checkout.userId) {
      throw new HttpsError("permission-denied", "Guests can't cancel a visit");
    }

    // A repeated call (double tap, retry after a lost response) finds its
    // own cancellation. An admin's (ADR-0042) voided a closed visit.
    if (
      checkout.status === "cancelled" &&
      checkout.cancelledBy === callerUid &&
      !checkout.closedAt
    ) {
      return;
    }
    if (checkout.status === "awaiting_payment") refuse("payment-pending");
    if (checkout.status !== "open") refuse("not-open");

    // Clients write items directly, without touching the checkout. Reading
    // the collection here is what catches one written meanwhile: the
    // transaction is serializable, so an item that commits before it does
    // makes it retry, and one that comes after is refused by the rules,
    // which require an open parent.
    const items = await tx.get(checkoutRef.collection("items").limit(1));
    if (!items.empty) refuse("has-costs");
    const usage = await tx.get(linkedUsageQuery(db, checkoutRef));
    if (!usage.empty) refuse("has-costs");
    const now = new Date();
    if (hasPendingTerminalAttempt(checkout, now.getTime())) refuse("payment-pending");
    if (await hasRunningMachineSession(tx, db, checkout.userId, now)) {
      refuse("machine-running");
    }

    tx.update(checkoutRef, {
      status: "cancelled",
      cancelledAt: FieldValue.serverTimestamp(),
      cancelledBy: callerUid,
      modifiedBy: callerUid,
      modifiedAt: FieldValue.serverTimestamp(),
      // As at a close: money that still arrives for one is an alert.
      terminalAttempts: FieldValue.delete(),
    });
  });

  logger.info("visit_cancelled", { event: "visit_cancelled", checkoutId });
  return { cancelled: true };
};
