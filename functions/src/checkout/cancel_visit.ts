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
import type { CheckoutEntity } from "../types/firestore_entities";
import {
  assertCheckoutPrincipal,
  effectiveUid,
  isAnonymousCaller,
} from "../invoice/close_checkout_and_get_payment";
import { APPROVAL_REPORT_WINDOW_MS } from "../invoice/terminal_payment";
import { askWalleeAbout, type AskedAttempts } from "../invoice/web_settlement";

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
  | "payment-pending"
  | "online-payment-pending";

const REFUSAL_MESSAGES: Record<CancelRefusal, string> = {
  "not-open": "Dieser Besuch ist nicht mehr offen.",
  "has-costs":
    "Auf deinem Besuch ist schon Material oder Maschinenzeit erfasst. " +
    "Das Team vor Ort hilft dir weiter.",
  "machine-running":
    "Eine Maschine scheint noch zu laufen. Beende sie zuerst am " +
    "Maschinenterminal. Läuft keine, hilft dir das Team vor Ort.",
  "payment-pending":
    "Für diesen Besuch läuft noch eine Zahlung am Terminal. Bitte versuche " +
    "es in ein paar Minuten nochmals.",
  // Lasts until Wallee ends it, which can take hours, unlike the terminal's.
  "online-payment-pending":
    "Für diesen Besuch läuft noch eine Online-Zahlung. Schliesse sie auf der " +
    "Zahlungsseite ab oder versuche es später nochmals.",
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
 * that is no longer open (`settleVisit`). Pure.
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
 * What Wallee says about the visit's online payments, just before it is
 * cancelled; a paid one closes the visit here. Fails when Wallee can't be
 * asked: unlike a close there is no hurry to cancel.
 */
async function askAboutOnlinePayments(checkout: CheckoutEntity): Promise<AskedAttempts> {
  try {
    return await askWalleeAbout(checkout.webAttempts ?? {});
  } catch (err) {
    logger.warn("cancelVisit: online payments not checked", {
      error: err instanceof Error ? err.message : String(err),
    });
    throw new HttpsError(
      "unavailable",
      "Der Zahlungsdienst antwortet gerade nicht. Bitte versuche es nochmals.",
    );
  }
}

/**
 * Whether an online payment may still take money (ADR-0055). By Wallee's
 * state, never by age; an attempt we didn't ask about is too new to know.
 */
export function hasPendingWebAttempt(
  checkout: Pick<CheckoutEntity, "webAttempts">,
  asked: AskedAttempts,
): boolean {
  return Object.keys(checkout.webAttempts ?? {}).some((n) => {
    const state = asked.get(n)?.state;
    return state !== "failed" && state !== "not-created";
  });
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

/** An authentication without a usage record counts as a session this long. */
export const RUNNING_SESSION_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Slack between an authentication and the end of the session it ended: the
 * terminal reports whole seconds of its own clock.
 */
const SESSION_END_TOLERANCE_MS = 5 * 1000;

/**
 * Whether a machine session of the person seems to be running. Nothing in
 * Firestore says so directly — a terminal reports a session only once it
 * ends — but it authenticates the badge first, so a recent completed
 * authentication that no usage record refers to may be a running session.
 *
 * It may also be a tap that started none, which must not keep an ordinary
 * visit from being cancelled: the tap that ends a session authenticates
 * anew when the terminal's cache is gone, so one followed by the end of a
 * session is ignored; a badge lifted too early or a declined takeover
 * leaves no trace at all, hence the age limit. A running session missed
 * this way costs nothing: its upload opens a new checkout (CHK-44).
 */
async function hasRunningMachineSession(
  tx: Transaction,
  db: Firestore,
  userRef: DocumentReference,
  now: Date,
): Promise<boolean> {
  const tokens = await tx.get(db.collection("tokens").where("userId", "==", userRef));
  // Not only the last hour: a session begun this morning can be the one a
  // tap just ended. Rolling, as sessions run across the start of a day.
  const since = Timestamp.fromMillis(now.getTime() - 24 * 60 * 60 * 1000);
  const unmatched: number[] = [];
  let lastSessionEnd = -Infinity;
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
      // The terminal reuses an authentication for several sessions.
      const usage = await tx.get(
        db.collection("usage_machine").where("authenticationId", "==", auth.ref),
      );
      if (usage.empty) unmatched.push((auth.get("created") as Timestamp).toMillis());
      for (const u of usage.docs) {
        lastSessionEnd = Math.max(lastSessionEnd, (u.get("endTime") as Timestamp).toMillis());
      }
    }
  }
  return unmatched.some(
    (created) =>
      now.getTime() - created <= RUNNING_SESSION_MAX_AGE_MS &&
      lastSessionEnd < created - SESSION_END_TOLERANCE_MS,
  );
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

  /**
   * Cancels, or returns the visit when its online payments must be asked
   * about first: that can't happen inside the transaction, and a visit
   * without any (nearly all) needs no read beforehand.
   */
  const cancel = (asked: AskedAttempts | null) =>
    db.runTransaction(async (tx): Promise<CheckoutEntity | null> => {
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
        return null;
      }
      if (checkout.status === "awaiting_payment") refuse("payment-pending");
      if (checkout.status !== "open") refuse("not-open");
      if (!asked && Object.keys(checkout.webAttempts ?? {}).length > 0) return checkout;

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
      if (hasPendingWebAttempt(checkout, asked ?? new Map())) {
        refuse("online-payment-pending");
      }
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
        webAttempts: FieldValue.delete(),
      });
      return null;
    });

  const paying = await cancel(null);
  if (paying) await cancel(await askAboutOnlinePayments(paying));

  logger.info("visit_cancelled", { event: "visit_cancelled", checkoutId });
  return { cancelled: true };
};
