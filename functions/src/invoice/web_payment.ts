// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Paying on Wallee's payment page from a person's own device (ADR-0056):
 * the callables. `prepareWebPayment` pays an open visit, `prepareBillPayment`
 * an open bill, and `checkWebPayment` tells the page the person comes back
 * to how it went.
 *
 * Preparing goes: ask Wallee about earlier attempts, store the new attempt,
 * create its transaction, store the transaction's id, hand out the page's
 * address. Nobody can pay before the id is stored, so whatever is paid can
 * be matched. Nothing here marks anything paid on the client's word;
 * `web_settlement.ts` does, on Wallee's.
 */

import * as logger from "firebase-functions/logger";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import {
  getFirestore,
  FieldValue,
  Timestamp,
  type DocumentReference,
  type Transaction,
} from "firebase-admin/firestore";
import {
  VISIT_PAYMENT_RETURN_PATH,
  approvedPayment,
  billOnlinePayability,
  billPaymentReturnPath,
  formatWebPaymentReference,
  isPaymentReferenceId,
  lastOpenedWebAttempt,
  type CheckWebPaymentRequest,
  type CheckWebPaymentResponse,
  type PrepareBillPaymentRequest,
  type PrepareOnlinePaymentResponse,
  type PrepareWebPaymentRequest,
  type WebPaymentStatus,
  type WebPaymentTarget,
} from "@oww/shared";
import type {
  CheckoutEntity,
  StoredWebAttempt,
  TerminalAttemptEntity,
  WebAttemptEntity,
} from "../types/firestore_entities";
import { stableKey } from "./attempt_settlement";
import {
  assertCheckoutPrincipal,
  isAnonymousCaller,
  isClosePersonInput,
  payerFromPersons,
  resolveExistingClose,
} from "./close_checkout_and_get_payment";
import { assertPaymentMethodAllowed, assertPaymentMethodEnabled } from "./commit_payment_method";
import {
  assertCheckoutOpen,
  CHECKOUT_CLOSED_REASON,
  priceAttempt,
  saveBillingAddress,
} from "./price_attempt";
import { formatBillReference, type BillEntity } from "./types";
import {
  askWalleeOrRefuse,
  recentWebAttempts,
  walleeUnavailable,
  type AskedAttempts,
  type WebAttemptState,
} from "./web_settlement";
import {
  walleeApi,
  walleeConfig,
  type NewWebTransaction,
  type WalleeConfig,
} from "../payments/wallee";
import { resolveCheckoutDomain } from "../util/checkout-domain";

/**
 * Attempts per visit or bill in a week, like at the terminal: a person retrying this
 * often needs the team. One whose transaction couldn't be created is
 * removed again and doesn't count.
 */
export const MAX_WEB_ATTEMPTS = 10;

/** All Wallee learns about a visit besides the amount. */
const VISIT_LINE_ITEM = "Werkstattbesuch";

// ── Shared by both prepares ──────────────────────────────────────────────

/** What an attempt pays, before it has its number and transaction. */
type AttemptContent<T extends StoredWebAttempt> = Omit<
  T,
  "reference" | "transactionId" | "openedAt"
>;

/** What a prepare decided in its transaction. */
type Decision =
  | { kind: "paid" }
  /** An earlier payment that can go on at Wallee. */
  | { kind: "resume"; transactionId: number }
  | { kind: "create"; attempt: number; transaction: NewWebTransaction };

/**
 * The payment page opens in the browser that asks for it, so the shared
 * kiosk has no use for it, and its badge sessions prove less than a login.
 */
function requireOwnDevice(request: CallableRequest<unknown>): string {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign-in required");
  if (request.auth.token.actsAs !== undefined) {
    throw new HttpsError(
      "permission-denied",
      "Online bezahlen geht nur auf deinem eigenen Gerät.",
    );
  }
  return request.auth.uid;
}

/**
 * Clients choose the id of a checkout they create. One that doesn't fit into
 * a payment reference is refused here, or anybody could cause an error alert.
 */
function requireDocId(value: unknown, name: string): string {
  if (typeof value !== "string" || !isPaymentReferenceId(value)) {
    throw new HttpsError("invalid-argument", `${name} is required`);
  }
  return value;
}

function requireConfig(): WalleeConfig {
  const config = walleeConfig();
  if (!config) {
    throw new HttpsError("failed-precondition", "Online bezahlen ist nicht eingerichtet.");
  }
  return config;
}

/**
 * The number of the earlier attempt to send the person back to, or null to
 * create a new one. Refuses when a new payment would knowingly risk charging twice:
 * another request is preparing one right now, or money arrived that
 * couldn't be booked.
 */
export function resumableAttempt<T>(
  attempts: Record<string, T>,
  asked: AskedAttempts,
  hasSameContent: (attempt: T) => boolean,
): string | null {
  const newestFirst = Object.keys(attempts).sort((a, b) => Number(b) - Number(a));
  const stateOf = (n: string) => asked.get(n);
  // An attempt we didn't ask about was stored since: a second tab or tap.
  if (newestFirst.some((n) => (stateOf(n) ?? "creating") === "creating")) {
    throw new HttpsError(
      "aborted",
      "Eine Zahlung wird bereits vorbereitet. Bitte versuche es gleich nochmals.",
    );
  }
  if (newestFirst.some((n) => stateOf(n) === "refused")) {
    throw new HttpsError(
      "failed-precondition",
      "Deine Zahlung konnte nicht zugeordnet werden. Bitte melde dich beim Team.",
    );
  }
  // Approved: its page forwards straight back to us, whatever changed since.
  return (
    newestFirst.find((n) => stateOf(n) === "authorized") ??
    newestFirst.find((n) => stateOf(n) === "unfinished" && hasSameContent(attempts[n])) ??
    null
  );
}

/** Notes that the person goes back to an earlier attempt's page. */
function resumeAttempt(
  tx: Transaction,
  ref: DocumentReference,
  attempts: Record<string, StoredWebAttempt>,
  attempt: string,
): Decision {
  tx.update(ref, { [`webAttempts.${attempt}.openedAt`]: Timestamp.now() });
  // Only an attempt with a transaction is unfinished or authorized.
  return { kind: "resume", transactionId: attempts[attempt].transactionId! };
}

/** Stores the new attempt under the next number and says what to create. */
function storeAttempt(
  tx: Transaction,
  ref: DocumentReference,
  stored: { webAttempts?: Record<string, StoredWebAttempt>; webAttemptCount?: number },
  args: {
    config: WalleeConfig;
    target: WebPaymentTarget;
    content: AttemptContent<StoredWebAttempt>;
    lineItemName: string;
    returnPath: string;
  },
): Decision {
  // A bill keeps its failed ones, which mustn't block it for good.
  if (Object.keys(recentWebAttempts(stored.webAttempts, Date.now())).length >= MAX_WEB_ATTEMPTS) {
    throw new HttpsError(
      "failed-precondition",
      "Zu viele Zahlungsversuche. Bitte melde dich beim Team.",
    );
  }
  const attempt = (stored.webAttemptCount ?? 0) + 1;
  const reference = formatWebPaymentReference({
    env: args.config.referenceEnv,
    target: args.target,
    id: ref.id,
    attempt,
  });
  tx.update(ref, {
    [`webAttempts.${attempt}`]: { reference, transactionId: null, ...args.content },
    webAttemptCount: attempt,
  });
  return {
    kind: "create",
    attempt,
    transaction: {
      reference,
      amount: args.content.amount,
      lineItemName: args.lineItemName,
      returnUrl: `https://${resolveCheckoutDomain()}${args.returnPath}`,
    },
  };
}

/** Carries a decision out at Wallee and answers with the page's address. */
async function openPaymentPage(
  ref: DocumentReference,
  decision: Decision,
): Promise<PrepareOnlinePaymentResponse> {
  if (decision.kind === "paid") return { status: "paid" };
  const transactionId =
    decision.kind === "resume"
      ? decision.transactionId
      : await createTransaction(ref, decision.attempt, decision.transaction);
  try {
    const paymentUrl = await (await walleeApi()).getPaymentPageUrl(transactionId);
    return { status: "redirect", paymentUrl };
  } catch (err) {
    throw walleeUnavailable("page-url", ref, err);
  }
}

async function createTransaction(
  ref: DocumentReference,
  attempt: number,
  transaction: NewWebTransaction,
): Promise<number> {
  let transactionId: number;
  try {
    transactionId = (await (await walleeApi()).createWebTransaction(transaction)).id;
  } catch (err) {
    // Should Wallee have created it after all, nobody has its page.
    await ref
      .update({ [`webAttempts.${attempt}`]: FieldValue.delete() })
      .catch((cleanup: unknown) =>
        logger.warn("web_payment attempt not removed", { path: ref.path, error: String(cleanup) }),
      );
    throw walleeUnavailable("create", ref, err);
  }
  await storeTransactionId(ref, attempt, transactionId);
  logger.info("web_payment_prepared", {
    event: "web_payment_prepared",
    transactionId,
    reference: transaction.reference,
    amount: transaction.amount,
  });
  return transactionId;
}

/**
 * Refuses when the attempt is gone: the visit closed another way while the
 * transaction was created, so its page must not be handed out.
 */
async function storeTransactionId(
  ref: DocumentReference,
  attempt: number,
  transactionId: number,
): Promise<void> {
  await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.get(`webAttempts.${attempt}`)) {
      throw new HttpsError(
        "failed-precondition",
        "Das ist inzwischen bereits abgeschlossen.",
        { reason: CHECKOUT_CLOSED_REASON },
      );
    }
    tx.update(ref, { [`webAttempts.${attempt}.transactionId`]: transactionId });
  });
}

const isSettled = (asked: AskedAttempts) =>
  [...asked.values()].includes("settled");

/**
 * Refuses to open a payment page while the feature flag is off (ADR-0058).
 * Once an attempt took money, `resumableAttempt` answers for it instead:
 * "not available" would tell the person that they haven't paid.
 */
async function assertMayPayOnline(
  asked: AskedAttempts,
  accountHolder: DocumentReference | null,
): Promise<void> {
  const states = [...asked.values()];
  if (states.includes("authorized") || states.includes("refused")) return;
  await assertPaymentMethodAllowed("wallee_web", accountHolder);
}

// ── A visit ──────────────────────────────────────────────────────────────

const paidOnline = (checkout: CheckoutEntity) =>
  checkout.status === "closed" && checkout.paymentMethod === "wallee_web";

/** Paid online, or approved and awaiting the money. */
const doneOnline = (checkout: CheckoutEntity) =>
  paidOnline(checkout) || approvedPayment(checkout)?.channel === "web";

/** The person would pay for the same thing again: reuse the page. */
function samePricedVisit(
  a: AttemptContent<WebAttemptEntity>,
  b: AttemptContent<WebAttemptEntity>,
): boolean {
  const content = ({ amount, usageType, persons, summary, items, machineUsageIds }: typeof a) =>
    stableKey({ amount, usageType, persons, summary, items, machineUsageIds });
  return content(a) === content(b);
}

async function loadOwnVisit(
  request: CallableRequest<unknown>,
  checkoutId: string,
  callerUid: string,
): Promise<{ ref: DocumentReference; checkout: CheckoutEntity }> {
  const ref = getFirestore().collection("checkouts").doc(checkoutId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", `Checkout ${checkoutId} not found`);
  const checkout = snap.data() as CheckoutEntity;
  assertCheckoutPrincipal(checkout, callerUid, isAnonymousCaller(request));
  return { ref, checkout };
}

/**
 * Callable (`billingCall`): start or continue paying an open visit online.
 * Takes the close's input and prices it on the server, like
 * `prepareTerminalPayment`; the visit stays open until Wallee approves.
 */
export const prepareWebPaymentHandler = async (
  request: CallableRequest<Partial<PrepareWebPaymentRequest>>,
): Promise<PrepareOnlinePaymentResponse> => {
  const callerUid = requireOwnDevice(request);
  const { checkoutId: rawId, persons, summary } = request.data ?? {};
  const checkoutId = requireDocId(rawId, "checkoutId");
  if (!Array.isArray(persons) || persons.length === 0 || !persons.every(isClosePersonInput)) {
    throw new HttpsError("invalid-argument", "persons is required");
  }
  const config = requireConfig();
  const isAnonymous = isAnonymousCaller(request);
  const { ref, checkout: before } = await loadOwnVisit(request, checkoutId, callerUid);
  if (doneOnline(before)) return { status: "paid" };
  const db = getFirestore();
  // Also refuses the method while the ops config offers it nowhere.
  assertPaymentMethodEnabled("wallee_web");

  const asked = await askWalleeOrRefuse(ref, before.webAttempts);
  // Approved counts too: asking has just taken the visit out of "open".
  if (isSettled(asked) || [...asked.values()].includes("authorized")) {
    return { status: "paid" };
  }
  await assertMayPayOnline(asked, before.userId ?? null);

  const resolved = await resolveExistingClose(callerUid, isAnonymous, {
    checkoutId,
    persons,
    context: `prepareWebPayment ${checkoutId}`,
  });
  const decision = await db.runTransaction(async (tx): Promise<Decision> => {
    const checkout = (await tx.get(ref)).data() as CheckoutEntity | undefined;
    if (!checkout) throw new HttpsError("not-found", `Checkout ${checkoutId} not found`);
    assertCheckoutPrincipal(checkout, callerUid, isAnonymous);
    // Its webhook can arrive between our question and this transaction.
    if (doneOnline(checkout)) return { kind: "paid" };
    assertCheckoutOpen(checkout);

    const { priced, billingAddressToSave } =
      await priceAttempt(tx, resolved, checkout, summary, callerUid);
    const resumed = resumableAttempt(checkout.webAttempts ?? {}, asked, (earlier) =>
      samePricedVisit(earlier, priced),
    );
    const next: Decision =
      resumed !== null
        ? resumeAttempt(tx, ref, checkout.webAttempts!, resumed)
        : storeAttempt(tx, ref, checkout, {
          config,
          target: "visit",
          content: priced,
          lineItemName: VISIT_LINE_ITEM,
          returnPath: VISIT_PAYMENT_RETURN_PATH,
        });
    saveBillingAddress(tx, checkout, billingAddressToSave);
    return next;
  });
  return openPaymentPage(ref, decision);
};

// ── An open bill ─────────────────────────────────────────────────────────

function assertOwnBill(bill: BillEntity | undefined, callerUid: string): asserts bill {
  if (!bill) throw new HttpsError("not-found", "Bill not found");
  if (bill.userId?.id !== callerUid) {
    throw new HttpsError("permission-denied", "Not the bill's owner");
  }
}

const NOT_PAYABLE_MESSAGES = {
  "not-due": "Bei dieser Rechnung ist nichts zu bezahlen.",
  "not-reconciled":
    "Diese Rechnung ist noch zu neu: Vielleicht ist deine Überweisung schon unterwegs.",
  "twint-not-reconciled":
    "Vielleicht hast du diese Rechnung schon mit TWINT bezahlt. Das müssen wir zuerst abgleichen.",
} as const;

async function loadReconciledUntilMs(): Promise<number | null> {
  const snap = await getFirestore().doc("config/paymentImport").get();
  return (snap.get("reconciledUntil") as Timestamp | undefined)?.toMillis() ?? null;
}

/** Callable (`billingCall`): start or continue paying an open bill online. */
export const prepareBillPaymentHandler = async (
  request: CallableRequest<Partial<PrepareBillPaymentRequest>>,
): Promise<PrepareOnlinePaymentResponse> => {
  const callerUid = requireOwnDevice(request);
  const billId = requireDocId(request.data?.billId, "billId");
  const config = requireConfig();
  const db = getFirestore();
  const ref = db.collection("bills").doc(billId);
  const before = (await ref.get()).data() as BillEntity | undefined;
  assertOwnBill(before, callerUid);
  if (before.paidAt) return { status: "paid" };
  assertPaymentMethodEnabled("wallee_web");

  const asked = await askWalleeOrRefuse(ref, before.webAttempts);
  if (isSettled(asked)) return { status: "paid" };
  await assertMayPayOnline(asked, before.userId);

  const reconciledUntilMs = await loadReconciledUntilMs();
  const decision = await db.runTransaction(async (tx): Promise<Decision> => {
    const bill = (await tx.get(ref)).data() as BillEntity | undefined;
    assertOwnBill(bill, callerUid);
    if (bill.paidAt) return { kind: "paid" };
    const payability = billOnlinePayability(bill, reconciledUntilMs);
    if (payability !== "payable") {
      throw new HttpsError("failed-precondition", NOT_PAYABLE_MESSAGES[payability], {
        reason: payability,
      });
    }
    const resumed = resumableAttempt(
      bill.webAttempts ?? {},
      asked,
      (earlier) => earlier.amount === bill.amount,
    );
    if (resumed !== null) return resumeAttempt(tx, ref, bill.webAttempts!, resumed);
    return storeAttempt(tx, ref, bill, {
      config,
      target: "bill",
      content: { amount: bill.amount, createdAt: Timestamp.now(), preparedBy: callerUid },
      lineItemName: formatBillReference(bill),
      returnPath: billPaymentReturnPath(billId),
    });
  });
  return openPaymentPage(ref, decision);
};

// ── The way back ─────────────────────────────────────────────────────────

/** An attempt that got a transaction is in one of these. */
type CreatedState = Exclude<WebAttemptState, "creating" | "not-created">;

/** "refused" stays pending: money arrived, and a person has to look at it. */
const STATUS_OF: Readonly<Record<CreatedState, WebPaymentStatus>> = {
  settled: "paid",
  refused: "pending",
  authorized: "approved",
  unfinished: "pending",
  failed: "failed",
};

/** The attempts that got a transaction; the person can only return from one. */
function createdAttempts<T extends StoredWebAttempt>(
  attempts: Record<string, T> | undefined,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(attempts ?? {}).filter(([, a]) => a.transactionId !== null),
  );
}

/**
 * The attempt to answer for: one that money was approved on, whichever that
 * is, otherwise the one whose page the person was sent to last.
 */
function attemptToReport<T extends StoredWebAttempt>(
  attempts: Record<string, T>,
  asked: AskedAttempts,
): { attempt: T; state: CreatedState } {
  const withState = (state: WebAttemptState) =>
    Object.keys(attempts).find((n) => asked.get(n) === state);
  const n =
    withState("settled") ??
    withState("refused") ??
    withState("authorized") ??
    lastOpenedWebAttempt(attempts)![0];
  return { attempt: attempts[n], state: asked.get(n) as CreatedState };
}

/**
 * Callable (`billingCall`): how the online payment of a visit or bill went.
 * Re-reads Wallee and books what is paid, so the page needn't wait for the
 * webhook.
 */
export const checkWebPaymentHandler = async (
  request: CallableRequest<{ checkoutId?: unknown; billId?: unknown } | CheckWebPaymentRequest>,
): Promise<CheckWebPaymentResponse> => {
  const callerUid = requireOwnDevice(request);
  const { checkoutId, billId } = (request.data ?? {}) as { checkoutId?: unknown; billId?: unknown };
  if (billId !== undefined) return checkBill(requireDocId(billId, "billId"), callerUid);
  return checkVisit(request, requireDocId(checkoutId, "checkoutId"), callerUid);
};

async function checkVisit(
  request: CallableRequest<unknown>,
  checkoutId: string,
  callerUid: string,
): Promise<CheckWebPaymentResponse> {
  const { ref, checkout } = await loadOwnVisit(request, checkoutId, callerUid);
  const approved = approvedPayment(checkout);
  if (approved?.channel === "web" && approved.attempt) {
    return approvedVisitAnswer(ref, checkout, approved.attempt);
  }
  if (checkout.status !== "open") return closedVisitAnswer(checkout);
  const attempts = createdAttempts(checkout.webAttempts);
  if (Object.keys(attempts).length === 0) return { status: "none" };

  const { attempt, state } = attemptToReport(attempts, await askWalleeOrRefuse(ref, attempts));
  if (state === "settled" || state === "refused") {
    // Booked just now, or closed another way meanwhile.
    const now = (await ref.get()).data() as CheckoutEntity | undefined;
    if (now && now.status !== "open") return closedVisitAnswer(now);
  }
  return {
    status: STATUS_OF[state],
    ...visitDetails(attempt.amount, attempt.persons, attempt.summary.tip),
  };
}

/**
 * An approved visit stays that way for the person until the money is there:
 * they were told they are done, and may have another visit open by now. If the
 * money never comes, the team is alerted (`alertUnconfirmedApprovals`). Not
 * being able to ask Wallee changes nothing about the approval either.
 */
async function approvedVisitAnswer(
  ref: DocumentReference,
  checkout: CheckoutEntity,
  attempt: TerminalAttemptEntity,
): Promise<CheckWebPaymentResponse> {
  const asked = await askWalleeOrRefuse(ref, checkout.webAttempts).catch(() => null);
  if (asked && isSettled(asked)) {
    const now = (await ref.get()).data() as CheckoutEntity | undefined;
    if (now?.status === "closed") return closedVisitAnswer(now);
  }
  return {
    status: "approved",
    ...visitDetails(attempt.amount, attempt.persons, attempt.summary.tip),
  };
}

function closedVisitAnswer(checkout: CheckoutEntity): CheckWebPaymentResponse {
  if (!paidOnline(checkout) || !checkout.summary) return { status: "none" };
  return {
    status: "paid",
    ...visitDetails(checkout.summary.totalPrice, checkout.persons, checkout.summary.tip),
  };
}

function visitDetails(
  amount: number,
  persons: CheckoutEntity["persons"],
  tip: number,
): Omit<CheckWebPaymentResponse, "status"> {
  return { amount, tip, payerEmail: payerFromPersons(persons)?.email ?? "" };
}

async function checkBill(billId: string, callerUid: string): Promise<CheckWebPaymentResponse> {
  const ref = getFirestore().collection("bills").doc(billId);
  const bill = (await ref.get()).data() as BillEntity | undefined;
  assertOwnBill(bill, callerUid);
  // However it was paid: there is nothing left to pay on it.
  if (bill.paidAt) return { status: "paid", amount: bill.amount };
  const attempts = createdAttempts(bill.webAttempts);
  if (bill.cancelledAt || Object.keys(attempts).length === 0) return { status: "none" };

  const { attempt, state } = attemptToReport(attempts, await askWalleeOrRefuse(ref, attempts));
  return { status: STATUS_OF[state], amount: attempt.amount };
}
