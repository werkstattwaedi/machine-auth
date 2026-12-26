// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Settling payments made on Wallee's payment page (ADR-0056), for a visit
 * or an open bill. We create these transactions, so the one that counts is
 * known by id: it is stored on the attempt, and nothing else settles it.
 *
 * Every way here starts from a transaction just read from Wallee: the
 * webhook, the nightly reconcile, or the person coming back or trying
 * again (`askWalleeAbout`).
 */

import * as logger from "firebase-functions/logger";
import { HttpsError } from "firebase-functions/v2/https";
import {
  getFirestore,
  FieldValue,
  Timestamp,
  type DocumentReference,
} from "firebase-admin/firestore";
import { parseWebPaymentReference, type WebPaymentReference } from "@oww/shared";
import type { CheckoutEntity, StoredWebAttempt } from "../types/firestore_entities";
import {
  alertIfReversed,
  alertOnce,
  isReversed,
  judgeCheckout,
  paidAtOf,
  paysAmount,
  reportOutcome,
  settleVisit,
  type SettleOutcome,
  type SettleSource,
} from "./attempt_settlement";
import type { BillEntity } from "./types";
import {
  WALLEE_UNPAID_FINAL_STATES,
  WALLEE_WEB_PAID_STATES,
  walleeApi,
  walleeConfig,
  type WalleeConfig,
  type WalleeTransaction,
} from "../payments/wallee";

/**
 * Decides what a payment page transaction means for us without touching
 * Firestore: an outcome when it can't settle anything, otherwise the
 * reference of what it pays. Exported for unit tests.
 */
export function classifyWebTransaction(
  transaction: WalleeTransaction,
  config: WalleeConfig,
): SettleOutcome | WebPaymentReference {
  if (!WALLEE_WEB_PAID_STATES.has(transaction.state)) return "ignored";
  return referenceOrRefusal(transaction, config);
}

/** `classifyWebTransaction` for a transaction with money, whatever its state. */
function referenceOrRefusal(
  transaction: WalleeTransaction,
  config: WalleeConfig,
): SettleOutcome | WebPaymentReference {
  const ref = parseWebPaymentReference(transaction.merchantReference);
  if (!ref) return "ignored";
  if (ref.env !== config.referenceEnv) return "other-environment";
  // Simulated money must never pay a real bill. A missing value is refused
  // too: a paid transaction always says where it was authorized.
  if (config.referenceEnv === "P" && transaction.authorizationEnvironment !== "PRODUCTION") {
    return "test-payment";
  }
  if ((transaction.currency ?? "").toUpperCase() !== "CHF") return "amount-mismatch";
  return ref;
}

/** Settles a payment page transaction just read from Wallee. Idempotent. */
export async function settleWebTransaction(
  transaction: WalleeTransaction,
  source: SettleSource,
  config: WalleeConfig,
): Promise<SettleOutcome> {
  const fields = {
    transactionId: transaction.id,
    reference: transaction.merchantReference,
    state: transaction.state,
    amount: transaction.authorizationAmount,
    source,
  };

  if (isReversed(transaction)) {
    const ref = parseWebPaymentReference(transaction.merchantReference);
    if (ref?.env === config.referenceEnv) {
      const collection = ref.target === "bill" ? "bills" : "checkouts";
      const paidRef = getFirestore().collection(collection).doc(ref.id);
      await alertIfReversed("web", paidRef, transaction, fields);
      // An approval taken back before the capture: the person was told they
      // are done. A visit awaiting it is alerted hourly, but a bill just stays
      // open.
      const attempts = (await paidRef.get()).get("webAttempts") as
        | Record<string, StoredWebAttempt>
        | undefined;
      if (ref.target === "bill" && ownAttempt(attempts, ref, transaction)) {
        await alertOnce("web", "approval-lost", transaction.id, { ...fields, billId: ref.id });
      }
    }
    return "ignored";
  }

  if (transaction.state === "AUTHORIZED") {
    return (await noteApproval(transaction, config)) ? "approved" : "ignored";
  }

  const ref = classifyWebTransaction(transaction, config);
  if (typeof ref === "string") {
    await reportOutcome("web", ref, transaction.id, {
      ...fields,
      currency: transaction.currency,
      authorizationEnvironment: transaction.authorizationEnvironment,
    });
    return ref;
  }

  if (ref.target === "bill") return settleBill(ref, transaction, fields);
  return settleVisit({
    channel: "web",
    checkoutRef: getFirestore().collection("checkouts").doc(ref.id),
    transaction,
    findAttempt: (checkout) => ownAttempt(checkout.webAttempts, ref, transaction),
    logFields: { ...fields, checkoutId: ref.id, attempt: ref.attempt },
  });
}

/**
 * An approved payment whose money Wallee is still capturing: usually a second,
 * but minutes have been seen. The person is done, so their visit stops being
 * the open one and awaits payment like one approved at the terminal (#812); it
 * gets no bill, and so no Quittung, before the capture. An open bill stays as
 * it is. False when the payment couldn't be booked either once it is captured;
 * the settlement alerts that, if it comes to it.
 */
async function noteApproval(
  transaction: WalleeTransaction,
  config: WalleeConfig,
): Promise<boolean> {
  const ref = referenceOrRefusal(transaction, config);
  if (typeof ref === "string") return false;
  const db = getFirestore();
  if (ref.target === "bill") {
    const bill = (await db.collection("bills").doc(ref.id).get()).data() as BillEntity | undefined;
    if (!bill || bill.paidAt || bill.cancelledAt) return false;
    const attempt = ownAttempt(bill.webAttempts, ref, transaction);
    return (
      !!attempt && paysAmount(transaction, attempt.amount) && paysAmount(transaction, bill.amount)
    );
  }

  const checkoutRef = db.collection("checkouts").doc(ref.id);
  const noted = await db.runTransaction(async (tx) => {
    const judged = judgeCheckout(
      (await tx.get(checkoutRef)).data() as CheckoutEntity | undefined,
      transaction,
      (checkout) => ownAttempt(checkout.webAttempts, ref, transaction),
    );
    // Captured and settled since Wallee was asked: approved all the same.
    if (typeof judged === "string") return judged === "already-settled" ? "before" : null;
    if (judged.checkout.status !== "open") return "before";
    tx.update(checkoutRef, {
      status: "awaiting_payment",
      webApproval: { attempt: ref.attempt, reportedAt: Timestamp.now(), alertedAt: null },
      modifiedAt: FieldValue.serverTimestamp(),
    });
    return "now";
  });
  if (noted === "now") {
    logger.info("web_payment_approved", {
      event: "web_payment_approved",
      transactionId: transaction.id,
      checkoutId: ref.id,
      attempt: ref.attempt,
    });
  }
  return noted !== null;
}

/** The attempt named by the reference, if this is the transaction we created for it. */
function ownAttempt<T extends { transactionId: number | null }>(
  attempts: Record<string, T> | undefined,
  ref: WebPaymentReference,
  transaction: WalleeTransaction,
): T | undefined {
  const attempt = attempts?.[String(ref.attempt)];
  return attempt?.transactionId === transaction.id ? attempt : undefined;
}

/**
 * Marks an open bill paid. Its method and document stay what was committed
 * (ADR-0052), so no trigger sends a mail or activates a membership: that
 * happened when the bill was committed.
 */
async function settleBill(
  ref: WebPaymentReference,
  transaction: WalleeTransaction,
  fields: Record<string, unknown>,
): Promise<SettleOutcome> {
  const db = getFirestore();
  const billRef = db.collection("bills").doc(ref.id);
  const outcome = await db.runTransaction(async (tx): Promise<SettleOutcome> => {
    const bill = (await tx.get(billRef)).data() as BillEntity | undefined;
    if (!bill) return "unmatched";
    // Paid another way (bank transfer) or cancelled meanwhile: the money is
    // too much and is refunded by hand, the bill stays as it is.
    if (bill.paidAt || bill.cancelledAt) {
      return bill.walleeTransactionId === transaction.id ? "already-settled" : "double-charge";
    }
    const attempt = ownAttempt(bill.webAttempts, ref, transaction);
    if (!attempt || attempt.reference !== transaction.merchantReference) return "unmatched";
    if (!paysAmount(transaction, attempt.amount) || !paysAmount(transaction, bill.amount)) {
      return "amount-mismatch";
    }
    tx.update(billRef, {
      paidAt: paidAtOf(transaction),
      paidVia: "wallee_web",
      walleeTransactionId: transaction.id,
      walleePaymentBrand: transaction.paymentBrand,
      webAttempts: FieldValue.delete(),
      modifiedBy: attempt.preparedBy,
      modifiedAt: Timestamp.now(),
    });
    return "settled";
  });
  await reportOutcome("web", outcome, transaction.id, {
    ...fields,
    billId: ref.id,
    attempt: ref.attempt,
  });
  return outcome;
}

// ── Asking Wallee about the attempts on a visit or bill ──────────────────

/**
 * - `settled`: paid, and now booked.
 * - `refused`: paid or approved, but it can't be booked (alerted once paid).
 * - `authorized`: approved, not captured yet; its visit awaits payment.
 * - `unfinished`: can still be paid on its page.
 * - `failed`: final, no money.
 * - `creating`: a request is creating its transaction right now.
 * - `not-created`: creating it broke off; nobody got a page to pay on.
 */
export type WebAttemptState =
  | "settled"
  | "refused"
  | "authorized"
  | "unfinished"
  | "failed"
  | "creating"
  | "not-created";

/** By attempt number. */
export type AskedAttempts = Map<string, WebAttemptState>;

/** Longer than creating a transaction can take (the callable's timeout). */
const CREATING_MS = 60 * 1000;

/**
 * Asks Wallee about every attempt and books what is paid. Goes by Wallee's
 * state only: how long an unfinished payment stays payable is up to Wallee.
 */
export async function askWalleeAbout(
  attempts: Record<string, StoredWebAttempt>,
  source: SettleSource = "person",
): Promise<AskedAttempts> {
  const asked: AskedAttempts = new Map();
  const created: [string, number][] = [];
  for (const [n, { transactionId, createdAt }] of Object.entries(attempts)) {
    if (transactionId !== null) created.push([n, transactionId]);
    else {
      const recent = Date.now() - createdAt.toMillis() < CREATING_MS;
      asked.set(n, recent ? "creating" : "not-created");
    }
  }
  if (created.length === 0) return asked;

  const config = walleeConfig();
  if (!config) throw new Error("Wallee is not configured");
  const api = await walleeApi();
  const transactions = await Promise.all(created.map(([, id]) => api.getTransaction(id)));
  // One after the other: two paid attempts of one visit are a double charge,
  // and which of them settles it shouldn't be a race.
  for (const [i, transaction] of transactions.entries()) {
    asked.set(created[i][0], await stateOf(transaction, source, config));
  }
  return asked;
}

/**
 * `askWalleeAbout` for a person waiting: when Wallee can't be asked they are
 * told to try again. A warning, not an alert: nothing was charged.
 */
export async function askWalleeOrRefuse(
  ref: DocumentReference,
  attempts: Record<string, StoredWebAttempt> | undefined,
): Promise<AskedAttempts> {
  try {
    return await askWalleeAbout(attempts ?? {});
  } catch (err) {
    throw walleeUnavailable("ask", ref, err);
  }
}

export function walleeUnavailable(
  step: string,
  ref: DocumentReference,
  err: unknown,
): HttpsError {
  logger.warn("web_payment_wallee_failed", {
    event: "web_payment_wallee_failed",
    step,
    path: ref.path,
    error: err instanceof Error ? err.message : String(err),
  });
  return new HttpsError(
    "unavailable",
    "Der Zahlungsdienst antwortet gerade nicht. Bitte versuche es nochmals.",
  );
}

async function stateOf(
  transaction: WalleeTransaction,
  source: SettleSource,
  config: WalleeConfig,
): Promise<WebAttemptState> {
  if (WALLEE_WEB_PAID_STATES.has(transaction.state)) {
    const outcome = await settleWebTransaction(transaction, source, config);
    return outcome === "settled" || outcome === "already-settled" ? "settled" : "refused";
  }
  if (WALLEE_UNPAID_FINAL_STATES.has(transaction.state)) return "failed";
  if (transaction.state !== "AUTHORIZED") return "unfinished";
  const approved = (await settleWebTransaction(transaction, source, config)) === "approved";
  return approved ? "authorized" : "refused";
}

/**
 * Attempts older than this are left out of the nightly look at stored ones;
 * Wallee ends an unfinished payment within hours.
 */
export const RECENT_WEB_ATTEMPT_MS = 7 * 24 * 60 * 60 * 1000;

/** The attempts young enough to still matter to a scheduled job. */
export function recentWebAttempts<T extends StoredWebAttempt>(
  attempts: Record<string, T> | undefined,
  nowMs: number,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(attempts ?? {}).filter(
      ([, a]) => nowMs - a.createdAt.toMillis() < RECENT_WEB_ATTEMPT_MS,
    ),
  );
}

/**
 * The reconcile's second look: asks Wallee about the attempts still stored
 * on unsettled visits and bills, by their ids. Doesn't depend on Wallee's search
 * finding them. Returns how many it settled.
 */
export async function settleStoredWebAttempts(now: Date): Promise<number> {
  const db = getFirestore();
  const [visits, bills] = await Promise.all([
    db.collection("checkouts").where("status", "in", ["open", "awaiting_payment"]).get(),
    // Only bills somebody ever started to pay online carry the counter.
    db.collection("bills").where("webAttemptCount", ">", 0).get(),
  ]);
  let settled = 0;
  for (const doc of [...visits.docs, ...bills.docs]) {
    const attempts = recentWebAttempts(
      doc.get("webAttempts") as Record<string, StoredWebAttempt> | undefined,
      now.getTime(),
    );
    if (Object.keys(attempts).length === 0) continue;
    // One broken attempt must not stop the others.
    try {
      const asked = await askWalleeAbout(attempts, "reconcile");
      const states = [...asked.values()];
      if (states.includes("settled")) {
        settled++;
        reportReconciled(doc.ref);
      } else if (states.includes("authorized")) {
        // Normally captured within minutes; until then nothing else can
        // close the visit.
        logger.warn("web_payment_not_captured", {
          event: "web_payment_not_captured",
          path: doc.ref.path,
        });
      }
    } catch (err) {
      logger.error("web_reconcile_failed", {
        event: "web_reconcile_failed",
        path: doc.ref.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return settled;
}

/** Neither the webhook nor the search brought this payment: worth knowing why. */
function reportReconciled(ref: DocumentReference): void {
  logger.warn("web_payment_reconciled", {
    event: "web_payment_reconciled",
    path: ref.path,
    foundBy: "stored-id",
  });
}
