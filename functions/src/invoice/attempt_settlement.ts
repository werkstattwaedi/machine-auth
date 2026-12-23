// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What the settlements of the two Wallee integrations share: the terminal
 * at the kiosk (`terminal_payment.ts`, ADR-0051) and the payment page on a
 * person's own device (`web_settlement.ts`, ADR-0055).
 *
 * Both price a visit into an *attempt* on the open checkout and close it
 * with exactly that attempt once Wallee confirms the money. They differ in
 * which transactions they accept, never in how the visit is closed.
 */

import * as logger from "firebase-functions/logger";
import {
  getFirestore,
  DocumentReference,
  FieldValue,
  Timestamp,
  type QueryDocumentSnapshot,
  type Transaction,
} from "firebase-admin/firestore";
import { defaultOwnerUsageType, isMachineItem, usageGroupsOf } from "@oww/shared";
import type {
  CheckoutEntity,
  CheckoutItemEntity,
  CheckoutPersonEntity,
  TerminalAttemptEntity,
} from "../types/firestore_entities";
import {
  addMachineTime,
  billableHours,
  openVisitForMachineTime,
} from "../checkout/machine_time";
import { allocateBill } from "./create_bill";
import type { WalleeTransaction } from "../payments/wallee";

/** Below this the amounts are the same CHF value (float noise). */
const AMOUNT_TOLERANCE = 0.005;

/** Which integration took the money; also the prefix of its log events. */
export type PaymentChannel = "terminal" | "web";

/** What started a settlement: only for the logs, all of them ask Wallee. */
export type SettleSource = "webhook" | "reconcile" | "person";

/** What a settlement did, for logs and tests. */
export type SettleOutcome =
  /** Closed the checkout with a paid bill. */
  | "settled"
  /** Already closed by this transaction (a repeated delivery). */
  | "already-settled"
  /** Not a paid payment of ours (state, terminal, interface). */
  | "ignored"
  /** A reference of the environment sharing the Wallee space. */
  | "other-environment"
  /** Paid, but no checkout or attempt of ours matches it. */
  | "unmatched"
  /** The authorized amount differs from the attempt. */
  | "amount-mismatch"
  /** Online only: simulated money offered to production (ADR-0055). */
  | "test-payment"
  /** The checkout or bill was already settled by something else: money twice. */
  | "double-charge";

/** The transaction paid what we asked for. */
export function paysAmount(transaction: WalleeTransaction, amount: number): boolean {
  return (
    transaction.authorizationAmount !== null &&
    Math.abs(transaction.authorizationAmount - amount) < AMOUNT_TOLERANCE
  );
}

/** The stored attempt a transaction may settle, or undefined. */
type FindAttempt = (checkout: CheckoutEntity) => TerminalAttemptEntity | undefined;

/**
 * What the checkout says about a paid transaction for it: an outcome when
 * it can't settle, otherwise the attempt it settles.
 */
function judgeCheckout(
  checkout: CheckoutEntity | undefined,
  transaction: WalleeTransaction,
  findAttempt: FindAttempt,
): SettleOutcome | { checkout: CheckoutEntity; attempt: TerminalAttemptEntity } {
  if (!checkout) return "unmatched";
  // Awaiting payment settles like open: any of its attempts (an earlier
  // one's money may still arrive), not only the one the kiosk reported.
  if (checkout.status !== "open" && checkout.status !== "awaiting_payment") {
    return checkout.walleeTransactionId === transaction.id ? "already-settled" : "double-charge";
  }
  const attempt = findAttempt(checkout);
  if (!attempt || attempt.reference !== transaction.merchantReference) return "unmatched";
  if (!paysAmount(transaction, attempt.amount)) return "amount-mismatch";
  return { checkout, attempt };
}

/** When the money was authorized, as the bill's payment date. */
export function paidAtOf(transaction: WalleeTransaction): Timestamp {
  return transaction.authorizedOn
    ? Timestamp.fromDate(transaction.authorizedOn)
    : Timestamp.now();
}

const CHANNEL_INFO = {
  terminal: { method: "wallee_terminal", ackSource: "terminal" },
  web: { method: "wallee_web", ackSource: "online" },
} as const;

/**
 * Closes an open visit with the attempt a paid transaction belongs to and
 * mints its paid bill. The caller has checked that the transaction is a
 * paid one of its channel; this checks it against the visit. Idempotent.
 */
export async function settleVisit(args: {
  channel: PaymentChannel;
  checkoutRef: DocumentReference;
  transaction: WalleeTransaction;
  findAttempt: FindAttempt;
  /** The cardholder receipt to print on the Quittung (terminal only). */
  loadReceiptText?: () => Promise<string | null>;
  logFields: Record<string, unknown>;
}): Promise<SettleOutcome> {
  const { channel, checkoutRef, transaction, findAttempt, logFields } = args;
  const { method, ackSource } = CHANNEL_INFO[channel];
  const db = getFirestore();
  // The reconcile hands in every paid payment of the last days, nearly all
  // settled long ago: decide those from a plain read, without the receipt
  // call and the transaction. Only what may settle goes on.
  const settled = judgeCheckout(
    (await checkoutRef.get()).data() as CheckoutEntity | undefined,
    transaction,
    findAttempt,
  );
  if (typeof settled === "string") {
    await reportOutcome(channel, settled, transaction.id, logFields);
    return settled;
  }

  // Fetched before the transaction: a network call has no place inside one.
  const receiptText = (await args.loadReceiptText?.()) ?? null;

  let changes: CheckoutChanges | null = null;
  let moved: MovedMachineTime | null = null;
  const outcome = await db.runTransaction(async (tx): Promise<SettleOutcome> => {
    changes = null;
    moved = null;
    const snap = await tx.get(checkoutRef);
    const judged = judgeCheckout(
      snap.data() as CheckoutEntity | undefined,
      transaction,
      findAttempt,
    );
    if (typeof judged === "string") return judged;
    const { checkout, attempt } = judged;
    // The person paid for what was priced: the Quittung's lines (read from
    // the items) must add up to that, so the items go back to the snapshot.
    // Reads first — a transaction can't read after writing.
    const itemsSnap = await tx.get(checkoutRef.collection("items"));
    const current = new Map(itemsSnap.docs.map((d) => [d.id, d.data() as CheckoutItemEntity]));
    const machineRowIds = new Set<string>();
    for (const [id, item] of [...current, ...Object.entries(attempt.items)]) {
      if (isMachineItem(item)) machineRowIds.add(id);
    }
    const late = new Map<string, QueryDocumentSnapshot[]>();
    for (const id of machineRowIds) {
      const priced = new Set(attempt.machineUsageIds[id] ?? []);
      const usage = await tx.get(linkedUsageQuery(checkoutRef.collection("items").doc(id)));
      const sessions = usage.docs.filter((d) => !priced.has(d.id));
      // Less than the smallest billed unit stays here: it costs nothing.
      // Only a person's badge starts a machine, so there is an account.
      if (checkout.userId && billableHours(sessions) > 0) late.set(id, sessions);
    }
    const moveLate = await planLateMachineTime(
      tx,
      checkoutRef,
      checkout,
      [...late].map(([id, sessions]) => ({
        row: current.get(id) ?? attempt.items[id],
        sessions,
      })),
    );
    changes = diffAgainstAttempt(attempt, current, checkout, new Set(late.keys()));
    // The rows go back to what was priced whenever they differ from it, also
    // when that is no change anybody has to follow up.
    const restoreItems = changes !== null || late.size > 0;

    const billRef = db.collection("bills").doc();
    await allocateBill(tx, db, {
      userId: checkout.userId ?? null,
      checkoutRefs: [checkoutRef],
      amount: attempt.amount,
      billRef,
      paymentMethod: method,
      preAck: { source: ackSource },
      paid: {
        paidAt: paidAtOf(transaction),
        paidVia: method,
        walleeTransactionId: transaction.id,
        walleeReceiptText: receiptText,
        walleePaymentBrand: transaction.paymentBrand,
      },
    });
    if (restoreItems) {
      const itemsCol = checkoutRef.collection("items");
      for (const id of current.keys()) {
        if (!(id in attempt.items)) tx.delete(itemsCol.doc(id));
      }
      for (const [id, item] of Object.entries(attempt.items)) {
        const now = current.get(id);
        if (!now || stableKey(now) !== stableKey(item)) tx.set(itemsCol.doc(id), item);
      }
    }
    moved = moveLate();
    tx.update(checkoutRef, {
      paymentMethod: method,
      status: "closed",
      // As priced — also undoing a CHK-40 switch to Reguläre Nutzung that
      // machine time arriving during the payment caused (that time is on
      // another visit now, see above).
      usageType: attempt.usageType,
      persons: attempt.persons,
      closedAt: FieldValue.serverTimestamp(),
      notes: null,
      summary: attempt.summary,
      modifiedBy: attempt.preparedBy,
      modifiedAt: FieldValue.serverTimestamp(),
      billRef,
      walleeTransactionId: transaction.id,
      terminalAttempts: FieldValue.delete(),
      terminalApproval: FieldValue.delete(),
      webAttempts: FieldValue.delete(),
    });
    return "settled";
  });

  await reportOutcome(channel, outcome, transaction.id, logFields);
  if (outcome === "settled" && changes) {
    await alertOnce(channel, "checkout-changed", transaction.id, { ...logFields, changes });
  }
  if (outcome === "settled" && moved) {
    logger.info(`${channel}_machine_time_moved`, {
      event: `${channel}_machine_time_moved`,
      ...logFields,
      ...(moved as MovedMachineTime),
    });
  }
  return outcome;
}

interface MovedMachineTime {
  toCheckoutId: string;
  usageIds: string[];
}

/**
 * Machine sessions that arrived after the visit was priced are in nobody's
 * payment. They go to the person's next open visit, as if they had been
 * uploaded after the close: otherwise an old payment page, payable for hours,
 * would pay for machine time it never showed. Reads now and returns the
 * writes, as a transaction needs them.
 */
async function planLateMachineTime(
  tx: Transaction,
  settledRef: DocumentReference,
  settled: CheckoutEntity,
  late: { row: CheckoutItemEntity; sessions: QueryDocumentSnapshot[] }[],
): Promise<() => MovedMachineTime | null> {
  const userRef = settled.userId;
  if (late.length === 0 || !userRef) return () => null;
  const db = getFirestore();
  const open = await tx.get(
    db.collection("checkouts").where("userId", "==", userRef).where("status", "==", "open"),
  );
  // One besides this visit exists when the terminal's approval parked it.
  const existing = open.docs.find((d) => d.id !== settledRef.id) ?? null;
  const checkoutRef = existing?.ref ?? db.collection("checkouts").doc();
  const user = (await tx.get(userRef)).data();
  const existingRows = existing ? (await tx.get(checkoutRef.collection("items"))).docs : [];
  const rows = late.map((l) => ({
    ...l,
    existingRow:
      existingRows.find(
        (d) => isMachineItem(d.data()) && d.data().catalogId?.path === l.row.catalogId?.path,
      ) ?? null,
  }));
  const sessions = late.flatMap((l) => l.sessions);
  // The day of the visit it was used on: settled the next night, the new
  // visit would otherwise cost a second usage fee (CHK-37).
  const openedAt = Timestamp.fromMillis(
    Math.max(
      settled.created.toMillis(),
      Math.min(...sessions.map((s) => (s.get("startTime") as Timestamp).toMillis())),
    ),
  );

  return () => {
    openVisitForMachineTime(tx, {
      checkoutRef,
      existing: existing ? (existing.data() as CheckoutEntity) : null,
      userRef,
      ownerUsageType: defaultOwnerUsageType(usageGroupsOf(user?.usageGroups)),
      workshops: [...new Set(late.map((l) => l.row.workshop))],
      openedAt,
    });
    for (const { row, sessions: ofRow, existingRow } of rows) {
      addMachineTime(tx, {
        checkoutRef,
        existingRow,
        row: {
          workshop: row.workshop,
          description: row.description,
          catalogId: row.catalogId,
          variantId: row.variantId ?? null,
          pricingModel: row.pricingModel ?? null,
          unitPrice: row.unitPrice,
        },
        hours: billableHours(ofRow),
        sessions: ofRow,
      });
    }
    return { toCheckoutId: checkoutRef.id, usageIds: sessions.map((s) => s.id) };
  };
}

/** `usage_machine` records accumulated into a checkout's machine row. */
export function linkedUsageQuery(itemRef: DocumentReference) {
  return getFirestore().collection("usage_machine").where("checkoutItemRef", "==", itemRef);
}

/**
 * What changed on the visit since the attempt was priced, ids and
 * quantities only (it goes to the logs). Null when nothing did.
 */
interface CheckoutChanges {
  added: { id: string; description: string; quantity: number }[];
  removed: { id: string; description: string; quantity: number }[];
  changed: { id: string; description: string; quantityDelta: number }[];
  personsChanged: boolean;
}

function diffAgainstAttempt(
  attempt: TerminalAttemptEntity,
  current: Map<string, CheckoutItemEntity>,
  checkout: CheckoutEntity,
  /** Machine rows that grew by sessions now on another visit: nothing lost. */
  movedRows: ReadonlySet<string>,
): CheckoutChanges | null {
  const changes: CheckoutChanges = {
    added: [],
    removed: [],
    changed: [],
    personsChanged: personsKey(checkout.persons) !== attempt.checkoutPersonsKey,
  };
  for (const [id, item] of current) {
    if (!(id in attempt.items) && !movedRows.has(id)) {
      changes.added.push({ id, description: item.description, quantity: item.quantity });
    }
  }
  for (const [id, item] of Object.entries(attempt.items)) {
    if (movedRows.has(id)) continue;
    const now = current.get(id);
    if (!now) {
      changes.removed.push({ id, description: item.description, quantity: item.quantity });
    } else if (stableKey(now) !== stableKey(item)) {
      changes.changed.push({
        id,
        description: item.description,
        quantityDelta: Math.round(((now.quantity ?? 0) - (item.quantity ?? 0)) * 1000) / 1000,
      });
    }
  }
  const any =
    changes.added.length > 0 ||
    changes.removed.length > 0 ||
    changes.changed.length > 0 ||
    changes.personsChanged;
  return any ? changes : null;
}

/** What a checkout's persons say. A line only getting its id, or losing it to
 * an older app, is no change anybody has to follow up. */
export function personsKey(persons: CheckoutPersonEntity[] | undefined): string {
  return stableKey((persons ?? []).map(({ lineId: _lineId, ...person }) => person));
}

/**
 * A comparable string of Firestore data: keys sorted, references by path,
 * timestamps by millis (JSON would expand a reference's whole client).
 */
export function stableKey(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, v) {
    const raw = this[key];
    if (raw instanceof DocumentReference) return `ref:${raw.path}`;
    if (raw instanceof Timestamp) return `ts:${raw.toMillis()}`;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return v;
  });
}

export async function reportOutcome(
  channel: PaymentChannel,
  outcome: SettleOutcome,
  transactionId: number,
  logFields: Record<string, unknown>,
): Promise<void> {
  switch (outcome) {
    case "settled":
      logger.info(`${channel}_payment_settled`, {
        event: `${channel}_payment_settled`,
        ...logFields,
      });
      break;
    // A double charge is money for a checkout already closed — by another
    // attempt, another method or a cancellation. All of these are refunded
    // by hand in the Wallee portal for now (ADR-0051).
    case "unmatched":
    case "amount-mismatch":
    case "test-payment":
    case "double-charge":
      await alertOnce(channel, outcome, transactionId, logFields);
      break;
    default:
      break;
  }
}

type AlertOutcome =
  | "unmatched"
  | "amount-mismatch"
  | "checkout-changed"
  | "test-payment"
  | "double-charge"
  | "voided";

/**
 * Each outcome a person has to look at: its level and its log event, which
 * the channel prefixes ("terminal_double_charge", "web_double_charge").
 */
const ALERTS: Record<AlertOutcome, { name: string; level: "warn" | "error" }> = {
  // At the terminal mostly a sale keyed in by hand.
  "unmatched": { name: "unmatched_payment", level: "warn" },
  "amount-mismatch": { name: "amount_mismatch", level: "error" },
  // Settled with what was paid; what changed on the visit since (items,
  // persons) is followed up by hand.
  "checkout-changed": { name: "checkout_changed", level: "warn" },
  "test-payment": { name: "test_payment", level: "error" },
  "double-charge": { name: "double_charge", level: "error" },
  "voided": { name: "payment_voided", level: "error" },
};

/** Markers outlive the reconcile's window, then Firestore TTL drops them. */
const ALERT_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Raises an alert once per transaction and outcome. The webhook's retries
 * and the reconcile see the same transaction again for days; a marker in
 * `terminalPaymentAlerts` turns the repeats into an info line. Failing to
 * write the marker alerts anyway: a repeat beats a missed alert.
 */
export async function alertOnce(
  channel: PaymentChannel,
  outcome: AlertOutcome,
  transactionId: number,
  fields: Record<string, unknown>,
): Promise<void> {
  const { name } = ALERTS[outcome];
  // Nobody keys in a payment page transaction by hand: money we asked for
  // that matches nothing is always wrong.
  const level =
    channel === "web" && outcome === "unmatched" ? "error" : ALERTS[outcome].level;
  const event = `${channel}_${name}`;
  const now = Date.now();
  try {
    await getFirestore()
      .collection("terminalPaymentAlerts")
      .doc(`${transactionId}_${outcome}`)
      .create({
        transactionId,
        outcome,
        reference: typeof fields.reference === "string" ? fields.reference : null,
        createdAt: Timestamp.fromMillis(now),
        expiresAt: Timestamp.fromMillis(now + ALERT_MARKER_TTL_MS),
      });
  } catch (err) {
    if ((err as { code?: number }).code === ALREADY_EXISTS) {
      logger.info(`${event} (already reported)`, { ...fields, outcome });
      return;
    }
  }
  logger[level](event, { event, ...fields });
}

/** gRPC status of a `create()` on an existing document. */
const ALREADY_EXISTS = 6;
