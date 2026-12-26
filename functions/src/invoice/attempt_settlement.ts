// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What the settlements of the two Wallee integrations share: the terminal
 * at the kiosk (`terminal_payment.ts`, ADR-0051) and the payment page on a
 * person's own device (`web_settlement.ts`, ADR-0056).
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
import {
  defaultOwnerUsageType,
  isMachineItem,
  usageGroupsOf,
  type PaymentChannel,
} from "@oww/shared";
import type {
  CheckoutEntity,
  CheckoutItemEntity,
  CheckoutPersonEntity,
  TerminalAttemptEntity,
} from "../types/firestore_entities";
import {
  addMachineTime,
  billableHours,
  ownerSwitchForMachineTime,
  sessionsOfVisit,
} from "../checkout/machine_time";
import { allocateBill } from "./create_bill";
import type { WalleeTransaction } from "../payments/wallee";

/** Below this the amounts are the same CHF value (float noise). */
const AMOUNT_TOLERANCE = 0.005;

/** Which integration took the money; also the prefix of its log events. */
export type { PaymentChannel };

/** What started a settlement: only for the logs, all of them ask Wallee. */
export type SettleSource = "webhook" | "reconcile" | "person";

/** What a settlement did, for logs and tests. */
export type SettleOutcome =
  /** Closed the checkout with a paid bill. */
  | "settled"
  /** Already closed by this transaction (a repeated delivery). */
  | "already-settled"
  /** Online only: approved but not captured; its visit now awaits payment. */
  | "approved"
  /** Not a paid payment of ours (state, terminal, interface). */
  | "ignored"
  /** A reference of the environment sharing the Wallee space. */
  | "other-environment"
  /** Paid, but no checkout or attempt of ours matches it. */
  | "unmatched"
  /** The authorized amount differs from the attempt. */
  | "amount-mismatch"
  /** Online only: simulated money offered to production (ADR-0056). */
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
export function judgeCheckout(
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
  let carriedOver: CarriedOver | null = null;
  const outcome = await db.runTransaction(async (tx): Promise<SettleOutcome> => {
    changes = null;
    carriedOver = null;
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
    const priced = new Set(Object.values(attempt.machineUsageIds).flat());
    const late = new Map<string, LateRow>();
    const lostUsageIds: string[] = [];
    for (const session of (await tx.get(sessionsOfVisit(checkoutRef))).docs) {
      if (priced.has(session.id)) continue;
      const id = (session.get("checkoutItemRef") as DocumentReference).id;
      const row = [current.get(id), attempt.items[id]].find((r) => r && isMachineItem(r));
      if (!row) {
        // The owner deleted or changed the row meanwhile, and its price with it.
        if (billableHours([session]) > 0) lostUsageIds.push(session.id);
        continue;
      }
      late.set(id, { row, sessions: [...(late.get(id)?.sessions ?? []), session] });
    }
    // Rows with late sessions move by those; a free item needs no next visit.
    const added = [...current].filter(
      ([id, item]) => !(id in attempt.items) && !late.has(id) && item.totalPrice > 0,
    );
    const carryOver = await planCarryOver(
      tx,
      checkoutRef,
      checkout,
      attempt,
      added,
      // Less than the smallest billed unit stays here: it costs nothing.
      [...late.values()].filter((l) => billableHours(l.sessions) > 0),
    );
    // What a person has to follow up: all but what moves. A guest's added
    // items don't move, as there is no next visit.
    const moving = new Set(checkout.userId ? added.map(([id]) => id) : []);
    const staying = new Map([...current].filter(([id]) => !moving.has(id)));
    changes = diffAgainstAttempt(attempt, staying, checkout, late, lostUsageIds);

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
    const itemsCol = checkoutRef.collection("items");
    for (const id of current.keys()) {
      if (!(id in attempt.items)) tx.delete(itemsCol.doc(id));
    }
    for (const [id, item] of Object.entries(attempt.items)) {
      const now = current.get(id);
      if (!now || stableKey(now) !== stableKey(item)) tx.set(itemsCol.doc(id), item);
    }
    carriedOver = carryOver();
    tx.update(checkoutRef, {
      paymentMethod: method,
      status: "closed",
      // As priced — also undoing a CHK-40 switch to Reguläre Nutzung that
      // machine time arriving during the payment caused (that time is on
      // the next visit now).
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
      webApproval: FieldValue.delete(),
    });
    return "settled";
  });

  await reportOutcome(channel, outcome, transaction.id, logFields);
  if (outcome === "settled" && changes) {
    await alertOnce(channel, "checkout-changed", transaction.id, { ...logFields, changes });
  }
  if (outcome === "settled" && carriedOver) {
    logger.info(`${channel}_carried_over`, {
      event: `${channel}_carried_over`,
      ...logFields,
      ...(carriedOver as CarriedOver),
    });
  }
  return outcome;
}

/** A machine row with the sessions that reached it after the pricing. */
interface LateRow {
  row: CheckoutItemEntity;
  sessions: QueryDocumentSnapshot[];
}

/** What a settlement moved to the person's next visit, for the logs. */
interface CarriedOver {
  toCheckoutId: string;
  itemIds: string[];
  usageIds: string[];
}

/**
 * Items and machine sessions that reached the visit after it was priced are
 * in nobody's payment. They go to the person's next open visit, as if they
 * had come after the close: otherwise an old payment page, payable for hours,
 * would pay for things it never showed. A new visit continues the paid one
 * with the same people, so the same day costs them no second usage fee.
 * Reads now and returns the writes, as a transaction needs them.
 */
async function planCarryOver(
  tx: Transaction,
  settledRef: DocumentReference,
  settled: CheckoutEntity,
  attempt: TerminalAttemptEntity,
  added: [string, CheckoutItemEntity][],
  lateRows: LateRow[],
): Promise<() => CarriedOver | null> {
  const userRef = settled.userId;
  // A guest has no next visit these could wait on.
  if ((added.length === 0 && lateRows.length === 0) || !userRef) return () => null;
  // One row per catalog entry: two could otherwise both add to the same row
  // of the other visit, the second overwriting the first.
  const byCatalog = new Map<string, LateRow>();
  for (const { row, sessions } of lateRows) {
    const key = row.catalogId?.path ?? "";
    const same = byCatalog.get(key);
    byCatalog.set(key, same ? { row: same.row, sessions: [...same.sessions, ...sessions] } : { row, sessions });
  }
  const late = [...byCatalog.values()];
  const db = getFirestore();
  const open = await tx.get(
    db.collection("checkouts").where("userId", "==", userRef).where("status", "==", "open"),
  );
  // One besides this visit exists when the terminal's approval parked it.
  const existing = open.docs.find((d) => d.id !== settledRef.id) ?? null;
  const nextRef = existing?.ref ?? db.collection("checkouts").doc();
  const existingRows = existing ? (await tx.get(nextRef.collection("items"))).docs : [];
  const user = (await tx.get(userRef)).data();
  const sessions = late.flatMap((l) => l.sessions);
  // The day of the paid visit, or a later one the machine ran on: settled
  // the next night, it would otherwise cost a second usage fee (CHK-37).
  const openedAtMs = Math.max(
    settled.created.toMillis(),
    ...(sessions.length > 0
      ? [Math.min(...sessions.map((s) => (s.get("startTime") as Timestamp).toMillis()))]
      : []),
  );
  const next: Pick<CheckoutEntity, "userId" | "usageType" | "persons"> = existing
    ? (existing.data() as CheckoutEntity)
    : {
      userId: userRef,
      usageType: attempt.usageType,
      persons: attempt.persons.map(({ entryFeeWaivedToday: _waived, ...person }) => person),
    };
  const ownerSwitch =
    late.length > 0
      ? ownerSwitchForMachineTime(next, defaultOwnerUsageType(usageGroupsOf(user?.usageGroups)))
      : null;
  const workshops = new Set([...added.map(([, i]) => i), ...late.map((l) => l.row)].map((i) => i.workshop));

  return () => {
    const changed = { ...ownerSwitch, modifiedAt: Timestamp.now() };
    if (existing) {
      tx.update(nextRef, { workshopsVisited: FieldValue.arrayUnion(...workshops), ...changed });
    } else {
      tx.set(nextRef, {
        ...next,
        status: "open",
        created: Timestamp.fromMillis(openedAtMs),
        workshopsVisited: [...workshops],
        modifiedBy: null,
        ...changed,
      });
    }
    for (const [id, item] of added) tx.set(nextRef.collection("items").doc(id), item);
    for (const { row, sessions: ofRow } of late) {
      addMachineTime(tx, {
        checkoutRef: nextRef,
        existingRow:
          existingRows.find(
            (d) =>
              isMachineItem(d.data()) &&
              !!row.catalogId &&
              d.data().catalogId?.path === row.catalogId.path,
          ) ?? null,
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
    return {
      toCheckoutId: nextRef.id,
      itemIds: added.map(([id]) => id),
      usageIds: sessions.map((s) => s.id),
    };
  };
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
  /** Later machine sessions whose row is gone, so nothing says their price. */
  lostUsageIds: string[];
}

function diffAgainstAttempt(
  attempt: TerminalAttemptEntity,
  current: Map<string, CheckoutItemEntity>,
  checkout: CheckoutEntity,
  late: ReadonlyMap<string, LateRow>,
  lostUsageIds: string[],
): CheckoutChanges | null {
  // A row that grew by just its later sessions lost nothing: they moved.
  const grewByLateTime = (id: string, now: CheckoutItemEntity) => {
    const sessions = late.get(id)?.sessions;
    if (!sessions) return false;
    const delta = now.quantity - (attempt.items[id]?.quantity ?? 0);
    // Each upload rounds to 0.01 h.
    return Math.abs(delta - billableHours(sessions)) <= 0.005 * (sessions.length + 2);
  };
  const changes: CheckoutChanges = {
    added: [],
    removed: [],
    changed: [],
    personsChanged: personsKey(checkout.persons) !== attempt.checkoutPersonsKey,
    lostUsageIds,
  };
  for (const [id, item] of current) {
    if (!(id in attempt.items) && !grewByLateTime(id, item)) {
      changes.added.push({ id, description: item.description, quantity: item.quantity });
    }
  }
  for (const [id, item] of Object.entries(attempt.items)) {
    const now = current.get(id);
    if (!now) {
      changes.removed.push({ id, description: item.description, quantity: item.quantity });
    } else if (stableKey(now) !== stableKey(item) && !grewByLateTime(id, now)) {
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
    changes.personsChanged ||
    lostUsageIds.length > 0;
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

/**
 * Whether the money went back. DECLINE as well: Wallee can still withdraw a
 * captured payment.
 */
export const isReversed = (transaction: WalleeTransaction): boolean =>
  transaction.state === "VOIDED" || transaction.state === "DECLINE";

/**
 * Alerts for a reversal after we booked the payment on `ref` (a visit or a
 * bill). Undoing that is a correction, so it is left to a person (ADR-0051).
 */
export async function alertIfReversed(
  channel: PaymentChannel,
  ref: DocumentReference,
  transaction: WalleeTransaction,
  logFields: Record<string, unknown>,
): Promise<void> {
  const settled = await ref.get();
  if (settled.get("walleeTransactionId") !== transaction.id) return;
  await alertOnce(channel, "voided", transaction.id, {
    ...logFields,
    path: ref.path,
    billId: (settled.get("billRef") as DocumentReference | null | undefined)?.id ?? null,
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
  | "approval-lost"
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
  // The bill is still open, though its person was told they are done.
  "approval-lost": { name: "approval_lost", level: "warn" },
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
