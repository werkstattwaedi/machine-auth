// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Paying at the kiosk's Wallee terminal (ADR-0051).
 *
 * The checkout stays open while the terminal waits, so "Abbrechen" and
 * "Zurück" can still return to an editable step 3 — which means no bill
 * (and no bill number) exists to send to the terminal. Instead:
 *
 *  1. `prepareTerminalPayment` validates and prices the close exactly like
 *     `closeCheckoutAndGetPayment`, creates no bill, and stores the priced
 *     input as an *attempt* on the open checkout. Its reference
 *     (`{P|S}-{checkoutId}-{attempt}`) goes to the terminal as
 *     `merchantReference`.
 *  2. Wallee confirms the payment by webhook (or the nightly reconcile
 *     finds it). `settleTransaction` gets the transaction as just re-read and,
 *     in one transaction, closes the checkout with exactly what the attempt
 *     priced and mints the bill already paid and committed. `onBillCreate`
 *     then renders and mails the Quittung (`isCommittedAtClose`). What
 *     changed on the visit since the attempt was priced is put back to the
 *     priced state and reported for a person to follow up.
 *
 * The client never tells the backend that something is paid; only Wallee
 * does. What the kiosk does report (#812) is the terminal's approval:
 * `reportTerminalApproval` moves the checkout from "open" to
 * "awaiting_payment", so the person who was told "paid" no longer finds an
 * open visit — still without a bill, and Wallee's confirmation closes it
 * from there as from "open". The report is audited, not trusted: it can
 * hide a checkout from "open" but never make it paid, and an approval
 * Wallee doesn't confirm is alerted (`alertUnconfirmedTerminalPayments`).
 */

import * as logger from "firebase-functions/logger";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import {
  chfToRappen,
  formatTerminalReference,
  parseTerminalReference,
  type ClosePersonInput,
} from "@oww/shared";
import type {
  CheckoutEntity,
  CheckoutSummaryEntity,
  TerminalAttemptEntity,
} from "../types/firestore_entities";
import {
  assertCheckoutPrincipal,
  effectiveUid,
  isAnonymousCaller,
  payerFromPersons,
  resolveExistingClose,
  settleOnlinePaymentsBeforeClose,
} from "./close_checkout_and_get_payment";
import {
  alertOnce,
  settleVisit,
  type SettleOutcome,
  type SettleSource,
} from "./attempt_settlement";
import { assertPaymentMethodAllowed } from "./commit_payment_method";
import {
  approvedAttempt,
  assertCheckoutOpen,
  priceAttempt,
  saveBillingAddress,
} from "./price_attempt";
import {
  WALLEE_PAID_STATES,
  walleeApi,
  walleeConfig,
  type WalleeConfig,
  type WalleeTransaction,
} from "../payments/wallee";

/**
 * Attempts per checkout. Each stores a copy of the priced close; a person
 * retrying this often needs the team, not another try.
 */
export const MAX_TERMINAL_ATTEMPTS = 10;

/**
 * How long after an attempt was prepared the kiosk may still report its
 * approval. Longer than the terminal waits for a card plus the payment
 * itself; a report this late isn't the kiosk reacting to the terminal.
 */
export const APPROVAL_REPORT_WINDOW_MS = 10 * 60 * 1000;

export interface PrepareTerminalPaymentRequest {
  checkoutId?: string;
  persons?: ClosePersonInput[];
  summary?: CheckoutSummaryEntity;
}

export interface PrepareTerminalPaymentResponse {
  checkoutId: string;
  attempt: number;
  /** Sent to the terminal as `merchantReference`. */
  reference: string;
  /** CHF, what the person pays. */
  amount: number;
  amountRappen: number;
  /** Where the Quittung goes, for the confirmation on screen. */
  payerEmail: string;
}

/**
 * Callable (`billingCall`): price a terminal attempt on an open checkout.
 * Takes the close's input; the donation and round-up exist only in the
 * client until then, so the attempt is the first place they are stored.
 *
 * Unlike the close it has no `newCheckout` branch: the kiosk creates the
 * checkout when the visit starts, so an open one always exists by step 3.
 */
export const prepareTerminalPaymentHandler = async (
  request: CallableRequest<PrepareTerminalPaymentRequest>,
): Promise<PrepareTerminalPaymentResponse> => {
  const data = request.data ?? {};
  const { checkoutId, persons } = data;
  if (typeof checkoutId !== "string" || !checkoutId) {
    throw new HttpsError("invalid-argument", "checkoutId is required");
  }
  if (!Array.isArray(persons) || persons.length === 0) {
    throw new HttpsError("invalid-argument", "persons is required");
  }
  const callerUid = effectiveUid(request);
  if (!callerUid) {
    throw new HttpsError("unauthenticated", "Sign-in required");
  }
  const config = walleeConfig();
  if (!config?.terminalId) {
    throw new HttpsError("failed-precondition", "Das Terminal ist nicht eingerichtet.");
  }
  const isAnonymous = isAnonymousCaller(request);

  const resolved = await resolveExistingClose(callerUid, isAnonymous, {
    checkoutId,
    persons,
    context: `prepareTerminalPayment ${checkoutId}`,
  });
  const db = getFirestore();
  // Also refuses the method while the ops config offers it nowhere.
  await assertPaymentMethodAllowed(
    "wallee_terminal",
    resolved.ownerId ? db.collection("users").doc(resolved.ownerId) : null,
  );

  await settleOnlinePaymentsBeforeClose(resolved.webAttempts, checkoutId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(resolved.checkoutRef);
    if (!snap.exists) {
      throw new HttpsError("not-found", `Checkout ${checkoutId} not found`);
    }
    const checkout = snap.data() as CheckoutEntity;
    assertCheckoutPrincipal(checkout, callerUid, isAnonymous);
    assertCheckoutOpen(checkout);
    if ((checkout.terminalAttemptCount ?? 0) >= MAX_TERMINAL_ATTEMPTS) {
      throw new HttpsError(
        "failed-precondition",
        "Zu viele Zahlungsversuche. Bitte melde dich beim Team.",
      );
    }

    const { priced, billingAddressToSave } = await priceAttempt(
      tx,
      resolved,
      checkout,
      data.summary,
      callerUid,
    );
    const attempt = (checkout.terminalAttemptCount ?? 0) + 1;
    const reference = formatTerminalReference({
      env: config.referenceEnv,
      checkoutId,
      attempt,
    });
    const entry: TerminalAttemptEntity = { reference, ...priced };
    tx.update(resolved.checkoutRef, {
      [`terminalAttempts.${attempt}`]: entry,
      terminalAttemptCount: attempt,
    });
    saveBillingAddress(tx, checkout, billingAddressToSave);
    logger.info("terminal_payment_prepared", {
      event: "terminal_payment_prepared",
      checkoutId,
      attempt,
      amount: priced.amount,
    });
    return {
      checkoutId,
      attempt,
      reference,
      amount: priced.amount,
      amountRappen: chfToRappen(priced.amount),
      payerEmail: payerFromPersons(resolved.persons)?.email ?? "",
    };
  });
};

export interface ReportTerminalApprovalRequest {
  checkoutId?: string;
  attempt?: number;
}

export interface ReportTerminalApprovalResponse {
  /** The checkout's status after the report. */
  status: "awaiting_payment" | "closed";
}

/**
 * Callable (`billingCall`): the kiosk's report that the terminal approved
 * attempt `n` (#812). Moves the open checkout to "awaiting_payment" — no
 * bill, nothing paid; only `settleTransaction` closes it.
 *
 * `prepareTerminalPayment` isn't kiosk-only, so anyone could call this for
 * their own checkout to drop it out of "open" (reminders, the next-day
 * badge-in block). It therefore only takes the latest attempt, shortly
 * after it was prepared, and the unconfirmed alert names who reported it.
 */
export const reportTerminalApprovalHandler = async (
  request: CallableRequest<ReportTerminalApprovalRequest>,
): Promise<ReportTerminalApprovalResponse> => {
  const { checkoutId, attempt } = request.data ?? {};
  if (typeof checkoutId !== "string" || !checkoutId) {
    throw new HttpsError("invalid-argument", "checkoutId is required");
  }
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1) {
    throw new HttpsError("invalid-argument", "attempt is required");
  }
  const callerUid = effectiveUid(request);
  if (!callerUid) {
    throw new HttpsError("unauthenticated", "Sign-in required");
  }
  const isAnonymous = isAnonymousCaller(request);
  const checkoutRef = getFirestore().collection("checkouts").doc(checkoutId);

  return getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(checkoutRef);
    if (!snap.exists) {
      throw new HttpsError("not-found", `Checkout ${checkoutId} not found`);
    }
    const checkout = snap.data() as CheckoutEntity;
    assertCheckoutPrincipal(checkout, callerUid, isAnonymous);
    const logFields = { checkoutId, attempt, reportedBy: callerUid };

    // Wallee's webhook usually beats the kiosk (~0.3 s), and the kiosk
    // retries: both leave nothing to do.
    if (checkout.status === "closed" && checkout.paymentMethod === "wallee_terminal") {
      return { status: "closed" as const };
    }
    if (checkout.status === "awaiting_payment") {
      return { status: "awaiting_payment" as const };
    }
    if (checkout.status !== "open") {
      throw new HttpsError("failed-precondition", "Dieser Besuch ist bereits abgeschlossen.");
    }
    const entry = checkout.terminalAttempts?.[String(attempt)];
    if (!entry || attempt !== checkout.terminalAttemptCount) {
      logger.warn("terminal_approval_refused", { event: "terminal_approval_refused", reason: "not-latest", ...logFields });
      throw new HttpsError("failed-precondition", "Unbekannter Zahlungsversuch.");
    }
    if (Date.now() - entry.createdAt.toMillis() > APPROVAL_REPORT_WINDOW_MS) {
      logger.warn("terminal_approval_refused", { event: "terminal_approval_refused", reason: "too-late", ...logFields });
      throw new HttpsError("failed-precondition", "Der Zahlungsversuch ist abgelaufen.");
    }

    tx.update(checkoutRef, {
      status: "awaiting_payment",
      terminalApproval: {
        attempt,
        reportedAt: Timestamp.now(),
        reportedBy: callerUid,
        alertedAt: null,
      },
      modifiedAt: FieldValue.serverTimestamp(),
    });
    logger.info("terminal_approval_reported", { event: "terminal_approval_reported", ...logFields });
    return { status: "awaiting_payment" as const };
  });
};

/** After the report, how long Wallee has before the team is alerted. */
export const UNCONFIRMED_GRACE_MS = 30 * 60 * 1000;
/** While a checkout keeps awaiting payment, the alert repeats this often. */
export const UNCONFIRMED_REALERT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Alerts every checkout the terminal approved that Wallee hasn't confirmed
 * after the grace period (#812) — the kiosk said "paid", no money arrived.
 * Needs no Wallee call, so it still runs while Wallee is unreachable.
 * Resolution is by hand: close it (no money came) or wait for Wallee —
 * never just reopen it, as a newer open checkout may exist by then.
 * Returns the ids it alerted, for tests.
 */
export async function alertUnconfirmedApprovals(now: Date = new Date()): Promise<string[]> {
  const db = getFirestore();
  // A handful of docs at most: equality on one field, no index needed.
  const awaiting = await db.collection("checkouts").where("status", "==", "awaiting_payment").get();
  const alerted: string[] = [];
  for (const doc of awaiting.docs) {
    // Re-checked and marked in a transaction: Wallee may settle it between
    // the query and the mark, and a closed checkout must neither alert nor
    // get a stray `terminalApproval` back.
    const due = await db.runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref);
      const checkout = snap.data() as CheckoutEntity | undefined;
      if (checkout?.status !== "awaiting_payment") return null;
      const approval = checkout.terminalApproval;
      if (!approval) {
        // Only a hand edit leaves it like this; nothing would ever clear it.
        logger.warn("terminal_awaiting_without_approval", { checkoutId: doc.id });
        return null;
      }
      if (now.getTime() - approval.reportedAt.toMillis() < UNCONFIRMED_GRACE_MS) return null;
      const lastAlert = approval.alertedAt?.toMillis();
      if (lastAlert !== undefined && now.getTime() - lastAlert < UNCONFIRMED_REALERT_MS) {
        return null;
      }
      tx.update(doc.ref, { "terminalApproval.alertedAt": Timestamp.fromDate(now) });
      return { approval, attempt: approvedAttempt(checkout) };
    });
    if (!due) continue;
    const { approval, attempt } = due;
    logger.error("terminal_payment_unconfirmed", {
      event: "terminal_payment_unconfirmed",
      checkoutId: doc.id,
      attempt: approval.attempt,
      reference: attempt?.reference ?? null,
      amount: attempt?.amount ?? null,
      preparedBy: attempt?.preparedBy ?? null,
      reportedBy: approval.reportedBy,
      reportedAt: approval.reportedAt.toDate().toISOString(),
    });
    alerted.push(doc.id);
  }
  return alerted;
}

/**
 * Decides what a Wallee transaction means for us without touching
 * Firestore; null when it should go on to the checkout. Exported for unit
 * tests.
 */
export function classifyTransaction(
  transaction: WalleeTransaction,
  config: WalleeConfig,
): SettleOutcome | null {
  if (!WALLEE_PAID_STATES.has(transaction.state)) return "ignored";
  if (transaction.userInterfaceType !== "TERMINAL") return "ignored";
  if (config.terminalId === null || transaction.terminalId !== config.terminalId) {
    return "ignored";
  }
  const ref = parseTerminalReference(transaction.merchantReference);
  if (!ref) return "unmatched";
  if (ref.env !== config.referenceEnv) return "other-environment";
  if ((transaction.currency ?? "").toUpperCase() !== "CHF") return "amount-mismatch";
  return null;
}

/**
 * The only way a terminal payment closes a checkout. The caller has just
 * read the transaction from Wallee — a webhook body carries ids only and
 * deliveries arrive out of order. Idempotent; throws on transient errors
 * so the webhook answers 5xx and Wallee retries.
 */
export async function settleTransaction(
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

  if (transaction.state === "VOIDED") {
    await alertIfSettledPaymentVoided(transaction, config, fields);
    return "ignored";
  }

  const early = classifyTransaction(transaction, config);
  if (early === "ignored") return early;
  if (early === "other-environment") {
    logger.debug("terminal payment of the other environment", fields);
    return early;
  }
  if (early === "unmatched") {
    // A sale started on the terminal itself (its own id as reference), or
    // a payment whose reference we can't read: money with no checkout.
    await alertOnce("terminal", early, transaction.id, fields);
    return early;
  }
  if (early === "amount-mismatch") {
    await alertOnce("terminal", early, transaction.id, { currency: transaction.currency, ...fields });
    return early;
  }

  const ref = parseTerminalReference(transaction.merchantReference)!;
  return settleVisit({
    channel: "terminal",
    checkoutRef: getFirestore().collection("checkouts").doc(ref.checkoutId),
    transaction,
    findAttempt: (checkout) => checkout.terminalAttempts?.[String(ref.attempt)],
    loadReceiptText: () => customerReceipt(transaction.id, fields),
    logFields: { ...fields, checkoutId: ref.checkoutId, attempt: ref.attempt },
  });
}

/**
 * Wallee requires the cardholder receipt on the customer's document;
 * without it we still settle (the money is real) and log for a reprint.
 */
async function customerReceipt(
  transactionId: number,
  fields: Record<string, unknown>,
): Promise<string | null> {
  try {
    return await (await walleeApi()).getCustomerReceiptText(transactionId);
  } catch (err) {
    logger.error("terminal_receipt_missing", {
      event: "terminal_receipt_missing",
      error: err instanceof Error ? err.message : String(err),
      ...fields,
    });
    return null;
  }
}

/**
 * A reversal at the terminal or in the portal after we closed the checkout
 * leaves a bill marked paid for money that went back. Un-settling a closed
 * visit (and its mailed Quittung) is a correction, so for now it is an
 * alert for the Kasse to handle by hand (ADR-0051).
 */
async function alertIfSettledPaymentVoided(
  transaction: WalleeTransaction,
  config: WalleeConfig,
  fields: Record<string, unknown>,
): Promise<void> {
  const ref = parseTerminalReference(transaction.merchantReference);
  if (!ref || ref.env !== config.referenceEnv) return;
  const snap = await getFirestore().collection("checkouts").doc(ref.checkoutId).get();
  const checkout = snap.data() as CheckoutEntity | undefined;
  if (checkout?.walleeTransactionId !== transaction.id) return;
  await alertOnce("terminal", "voided", transaction.id, {
    checkoutId: ref.checkoutId,
    billId: checkout.billRef?.id ?? null,
    ...fields,
  });
}
