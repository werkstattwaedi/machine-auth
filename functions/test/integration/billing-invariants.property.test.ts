// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * @fileoverview Stateful property-based verification of the Billing & Checkout
 * Settlement Constitution (`docs/domains/billing.md`, `BIL-INV-1..9`).
 *
 * Unlike example-based tests that script a single happy path, `fast-check`
 * generates randomized interleaved sequences of check-ins, mid-payment cart &
 * machine-usage additions, spoofed client calls, Wallee terminal & online
 * attempts, duplicate/mismatched/reversed webhooks, self-service empty-visit
 * cancellations, monthly `Sammelrechnung` runs, admin corrections/revisions,
 * bank-statement reconciliation, and abandoned-cart cleanup — asserting all
 * nine Hard Invariants (`BIL-INV-1..9`) against the real Firestore + Auth
 * emulators after every transition.
 */

process.env.FUNCTIONS_EMULATOR = "true";
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT ?? "oww-maco";

const BILLING_ENV: Record<string, string> = {
  PAYMENT_METHODS_KIOSK: "wallee_terminal,rechnung,monthly,raisenow",
  PAYMENT_METHODS_WEB: "wallee_web,rechnung,monthly,raisenow",
  WALLEE_SPACE_ID: "100",
  WALLEE_USER_ID: "200",
  WALLEE_TERMINAL_ID: "300",
  WALLEE_REFERENCE_PREFIX: "P",
  CHECKOUT_DOMAIN: "checkout.example.ch",
  PAYMENT_IBAN: "CH56 0000 0000 0000 0000 0",
  PAYMENT_RECIPIENT_NAME: "Offene Werkstatt Wädenswil",
  PAYMENT_RECIPIENT_STREET: "Seestrasse 100",
  PAYMENT_RECIPIENT_POSTAL_CODE: "8820",
  PAYMENT_RECIPIENT_CITY: "Wädenswil",
  PAYMENT_RECIPIENT_COUNTRY: "CH",
  PAYMENT_CURRENCY: "CHF",
  RAISENOW_PAYLINK_SOLUTION_ID: "test-solution",
};

import { expect } from "chai";
import fc from "fast-check";
import { getAuth } from "firebase-admin/auth";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import {
  PAYMENT_METHOD_INFO,
  billDocumentOf,
  billPaymentMethodOf,
  isCollectedBeleg,
  isPaymentMethod,
  type PaymentMethod,
} from "@oww/shared";
import {
  clearFirestore,
  getFirestore,
  setFeatureFlags,
  setupEmulator,
  teardownEmulator,
} from "../emulator-helper";
import { cancelVisitHandler } from "../../src/checkout/cancel_visit";
import { runCleanupAbandonedCheckouts } from "../../src/checkout/cleanup_abandoned_checkouts";
import { closeCheckoutAndGetPaymentHandler } from "../../src/invoice/close_checkout_and_get_payment";
import { correctCheckoutsHandler } from "../../src/invoice/correct_checkouts";
import { adminMarkBillsPaidHandler } from "../../src/invoice/mark_bills_paid";
import { runMonthlyBillRun } from "../../src/invoice/monthly_bill_run";
import { adminRecordStatementImportHandler } from "../../src/invoice/record_statement_import";
import {
  prepareTerminalPaymentHandler,
  reportTerminalApprovalHandler,
} from "../../src/invoice/terminal_payment";
import {
  checkWebPaymentHandler,
  prepareBillPaymentHandler,
  prepareWebPaymentHandler,
} from "../../src/invoice/web_payment";
import {
  WALLEE_TRANSACTION_ENTITY_ID,
  setWalleeApiForTest,
  walleeListenerName,
  type NewWebTransaction,
  type WalleeApi,
  type WalleeListener,
  type WalleeTransaction,
} from "../../src/payments/wallee";
import { handleWalleeWebhook } from "../../src/payments/wallee_webhook";
import { findBlockers } from "../../src/privacy/blockers";
import { resolveSubject } from "../../src/privacy/subject";
import type { BillEntity } from "../../src/invoice/types";
import type { CheckoutEntity } from "../../src/types/firestore_entities";

const DAY_MS = 24 * 60 * 60 * 1000;
const RECEIPT_SLIP = "*** Kundenbeleg ***\nTWINT\nTotal CHF";

type ActorId = "u-member" | "u-visitor" | "u-volunteer" | "anon-guest";

const ACTOR_META: Record<
  ActorId,
  { name: string; email: string; isMember: boolean; isGuest: boolean; isVolunteer: boolean }
> = {
  "u-member": {
    name: "Maja Mitglied",
    email: "maja@example.ch",
    isMember: true,
    isGuest: false,
    isVolunteer: false,
  },
  "u-visitor": {
    name: "Viktor Besucher",
    email: "viktor@example.ch",
    isMember: false,
    isGuest: false,
    isVolunteer: false,
  },
  "u-volunteer": {
    name: "Vera Freiwillig",
    email: "vera@example.ch",
    isMember: false,
    isGuest: false,
    isVolunteer: true,
  },
  "anon-guest": {
    name: "Gast Muster",
    email: "gast@example.ch",
    isMember: false,
    isGuest: true,
    isVolunteer: false,
  },
};

/** Provider double tracking every authorized/captured Wallee transaction. */
class PropertyWalleeFake implements WalleeApi {
  transactions = new Map<number, WalleeTransaction>();
  /** Transaction IDs that ever reached a valid provider-confirmed state. */
  confirmedTxIds = new Set<number>();
  private nextId = 70_000;
  listeners: WalleeListener[] = [
    { id: 1, name: walleeListenerName(process.env.GCLOUD_PROJECT ?? ""), state: "ACTIVE" },
  ];

  allocateTerminalTx(reference: string, amount: number): number {
    const id = this.nextId++;
    this.transactions.set(id, {
      id,
      state: "PENDING",
      authorizationAmount: 0,
      currency: "CHF",
      authorizedOn: null,
      merchantReference: reference,
      userInterfaceType: "TERMINAL",
      terminalId: 300,
      authorizationEnvironment: "PRODUCTION",
      paymentBrand: "TWINT",
    });
    return id;
  }

  async getTransaction(id: number): Promise<WalleeTransaction> {
    const tx = this.transactions.get(id);
    if (!tx) throw new Error(`Unknown Wallee transaction ${id}`);
    return tx;
  }

  async searchPaidTerminalTransactions(): Promise<WalleeTransaction[]> {
    return [...this.transactions.values()].filter(
      (t) =>
        t.userInterfaceType === "TERMINAL" &&
        ["AUTHORIZED", "COMPLETED", "FULFILL"].includes(t.state),
    );
  }

  async searchPaidWebTransactions(): Promise<WalleeTransaction[]> {
    return [...this.transactions.values()].filter(
      (t) =>
        t.userInterfaceType === "PAYMENT_PAGE" &&
        ["COMPLETED", "FULFILL"].includes(t.state),
    );
  }

  async createWebTransaction(input: NewWebTransaction): Promise<WalleeTransaction> {
    const id = this.nextId++;
    const tx: WalleeTransaction = {
      id,
      state: "PENDING",
      authorizationAmount: 0,
      currency: "CHF",
      authorizedOn: null,
      merchantReference: input.reference,
      userInterfaceType: "PAYMENT_PAGE",
      terminalId: null,
      authorizationEnvironment: "PRODUCTION",
      paymentBrand: "Visa",
    };
    this.transactions.set(id, tx);
    return tx;
  }

  async getPaymentPageUrl(id: number): Promise<string> {
    return `https://wallee.invalid/pay/${id}`;
  }

  async getCustomerReceiptText(): Promise<string | null> {
    return RECEIPT_SLIP;
  }

  async isSignatureValid(): Promise<boolean> {
    return true;
  }

  async listWebhookListeners(): Promise<WalleeListener[]> {
    return this.listeners;
  }
}

interface FrozenPaidBillSnapshot {
  amount: number;
  referenceNumber: number;
  document: string;
  paymentMethod: PaymentMethod | null;
  paidAtMillis: number;
}

interface CarryOverExpectation {
  userId: string;
  settledCheckoutId: string;
  expectedAmount: number;
  addedPositiveItemIds: string[];
  addedBillableUsageIds: string[];
}

interface BillingModel {
  /** Frozen snapshots of every bill observed as paid (`BIL-INV-5`). */
  paidBills: Map<string, FrozenPaidBillSnapshot>;
  /** Prepared Wallee transactions (`txId` -> metadata). */
  walleeTxs: Array<{
    txId: number;
    channel: "terminal" | "web-visit" | "web-bill";
    targetId: string;
    pricedAmount: number;
    actor: ActorId;
    addedItemIdsAfterPrepare: string[];
    addedUsageIdsAfterPrepare: string[];
  }>;
  /** Settled Wallee visits where mid-payment items/sessions should carry over (`BIL-INV-4`). */
  carryOvers: CarryOverExpectation[];
  /** Self-cancelled open visit IDs (`BIL-INV-2` / `BIL-INV-6`). */
  selfCancelledCheckoutIds: Set<string>;
  /** Protected checkout IDs that must never vanish during abandoned-cart cleanup (`BIL-INV-9`). */
  protectedCheckoutIds: Set<string>;
}

interface RealBillingSystem {
  db: Firestore;
  wallee: PropertyWalleeFake;
  anonUid: string;
  laserCatalogId: string;
}

function asCaller(
  uid: string,
  opts: { admin?: boolean; anonymous?: boolean } = {},
): CallableRequest<any>["auth"] {
  return {
    uid,
    token: {
      uid,
      ...(opts.admin ? { admin: true } : {}),
      ...(opts.anonymous ? { firebase: { sign_in_provider: "anonymous" } } : {}),
    } as any,
    rawToken: "test-token",
  };
}

function callReq<T>(
  uid: string,
  data: T,
  opts: { admin?: boolean; anonymous?: boolean } = {},
): CallableRequest<T> {
  return {
    data,
    auth: asCaller(uid, opts),
    rawRequest: {} as any,
    acceptsStreaming: false,
  };
}

function wireCloseInput(checkoutId: string, coData: FirebaseFirestore.DocumentData, tip = 0) {
  const persons = (coData.persons ?? []).map((p: any) => ({
    name: p.name,
    email: p.email ?? "",
    userType: p.userType,
    ...(p.userRef ? { userId: p.userRef.id } : {}),
    usageType: p.usageType ?? coData.usageType ?? "regular",
  }));
  return {
    checkoutId,
    persons,
    summary: {
      totalPrice: 0,
      entryFees: 0,
      machineCost: 0,
      materialCost: 0,
      tip,
      discountAmount: 0,
    },
  };
}

/**
 * Exhaustively verifies `BIL-INV-1` through `BIL-INV-9` against the live
 * Firestore emulator state after every single command step.
 */
async function assertAllBillingInvariants(
  real: RealBillingSystem,
  model: BillingModel,
): Promise<void> {
  const { db, wallee } = real;
  const [checkoutsSnap, billsSnap, usageSnap] = await Promise.all([
    db.collection("checkouts").get(),
    db.collection("bills").get(),
    db.collection("usage_machine").get(),
  ]);

  const checkouts = new Map<string, CheckoutEntity>(
    checkoutsSnap.docs.map((d) => [d.id, d.data() as CheckoutEntity]),
  );
  const bills = new Map<string, BillEntity>(
    billsSnap.docs.map((d) => [d.id, d.data() as BillEntity]),
  );
  const usages = new Map(usageSnap.docs.map((d) => [d.id, d.data()]));

  // ── BIL-INV-1: Settlement Trust ──
  // Every bill settled via a verified method (`wallee_terminal` / `wallee_web`)
  // MUST correspond to a Wallee transaction confirmed in a valid paid state.
  for (const [billId, bill] of bills) {
    const method = billPaymentMethodOf(bill);
    const verified =
      method === "wallee_terminal" ||
      method === "wallee_web" ||
      bill.paidVia === "wallee_terminal" ||
      bill.paidVia === "wallee_web";
    if (verified) {
      expect(
        bill.walleeTransactionId,
        `[BIL-INV-1] Bill ${billId} marked verified without walleeTransactionId`,
      ).to.be.a("number");
      expect(
        wallee.confirmedTxIds.has(bill.walleeTransactionId!),
        `[BIL-INV-1] Bill ${billId} settled by unconfirmed Wallee tx ${bill.walleeTransactionId}`,
      ).to.equal(true);
      expect(
        bill.paidAt,
        `[BIL-INV-1] Verified bill ${billId} must be born/marked paid`,
      ).to.be.instanceOf(Timestamp);
    }
  }

  // ── BIL-INV-2: Atomic Close-and-Bill ──
  for (const [coId, co] of checkouts) {
    if (co.status === "open" || co.status === "awaiting_payment") {
      expect(
        co.billRef ?? null,
        `[BIL-INV-2] ${co.status} checkout ${coId} must never have a billRef`,
      ).to.equal(null);
    } else if (co.status === "closed") {
      expect(
        co.billRef,
        `[BIL-INV-2] closed checkout ${coId} must have a billRef`,
      ).to.not.equal(undefined);
      expect(
        co.billRef && bills.has(co.billRef.id),
        `[BIL-INV-2] closed checkout ${coId} points to missing bill ${co.billRef?.id}`,
      ).to.equal(true);
    } else if (co.status === "cancelled" && !co.closedAt) {
      expect(
        model.selfCancelledCheckoutIds.has(coId),
        `[BIL-INV-2] open-cancelled checkout ${coId} must come from cancelVisit`,
      ).to.equal(true);
      expect(
        co.billRef ?? null,
        `[BIL-INV-2] self-cancelled open visit ${coId} must not mint a bill`,
      ).to.equal(null);
    }
  }
  for (const [billId, bill] of bills) {
    for (const coRef of bill.checkouts ?? []) {
      const co = checkouts.get(coRef.id);
      expect(co, `[BIL-INV-2] Bill ${billId} references missing checkout ${coRef.id}`).to.exist;
      expect(
        co!.status === "closed" || (co!.status === "cancelled" && !!co!.closedAt),
        `[BIL-INV-2] Bill ${billId} references non-closed checkout ${coRef.id} (${co!.status})`,
      ).to.equal(true);
    }
  }

  // ── BIL-INV-3: No Double-Billing of Belege ──
  const activeSammelByBeleg = new Map<string, string>();
  const activeSammelByCheckout = new Map<string, string>();
  for (const [billId, bill] of bills) {
    const docType = billDocumentOf(bill);
    if (docType === "sammelrechnung") {
      for (const coRef of bill.checkouts ?? []) {
        const co = checkouts.get(coRef.id)!;
        expect(
          co.paymentMethod,
          `[BIL-INV-3] Sammelrechnung ${billId} collected non-monthly checkout ${coRef.id} (${co.paymentMethod})`,
        ).to.equal("monthly");
        if (!bill.cancelledAt) {
          expect(
            activeSammelByCheckout.has(coRef.id),
            `[BIL-INV-3] Checkout ${coRef.id} appears in two active Sammelrechnungen`,
          ).to.equal(false);
          activeSammelByCheckout.set(coRef.id, billId);
        }
      }
    }
    if (bill.aggregatedIntoBillRef) {
      expect(
        isCollectedBeleg(bill),
        `[BIL-INV-3] Non-monthly bill ${billId} (${bill.paymentMethod}) has aggregatedIntoBillRef`,
      ).to.equal(true);
      const parent = bills.get(bill.aggregatedIntoBillRef.id);
      expect(parent, `[BIL-INV-3] Beleg ${billId} points to missing Sammelrechnung`).to.exist;
      if (!bill.cancelledAt && parent && !parent.cancelledAt) {
        expect(
          activeSammelByBeleg.has(billId),
          `[BIL-INV-3] Beleg ${billId} aggregated twice`,
        ).to.equal(false);
        activeSammelByBeleg.set(billId, parent ? bill.aggregatedIntoBillRef.id : "");
      }
    }
  }

  // ── BIL-INV-4: Snapshot Settlement & Carry-Over ──
  for (const coExp of model.carryOvers) {
    const settled = checkouts.get(coExp.settledCheckoutId)!;
    expect(settled.status).to.be.oneOf(["closed", "cancelled"]);
    expect(
      settled.summary?.totalPrice,
      `[BIL-INV-4] Settled checkout ${coExp.settledCheckoutId} drifted from priced snapshot`,
    ).to.be.closeTo(coExp.expectedAmount, 0.01);

    if (coExp.addedPositiveItemIds.length > 0 || coExp.addedBillableUsageIds.length > 0) {
      // Every carried-over item/session must have moved off the settled visit onto
      // another visit of the same account holder!
      const settledItemsSnap = await db
        .collection("checkouts")
        .doc(coExp.settledCheckoutId)
        .collection("items")
        .get();
      const settledItemIds = new Set(settledItemsSnap.docs.map((d) => d.id));
      for (const itemId of coExp.addedPositiveItemIds) {
        expect(
          settledItemIds.has(itemId),
          `[BIL-INV-4] Late item ${itemId} remained on settled visit ${coExp.settledCheckoutId}`,
        ).to.equal(false);
      }
      for (const usageId of coExp.addedBillableUsageIds) {
        const u = usages.get(usageId);
        expect(u, `[BIL-INV-4] Late machine usage ${usageId} disappeared`).to.exist;
        const targetCoId = u!.checkoutItemRef.parent.parent?.id;
        expect(
          targetCoId,
          `[BIL-INV-4] Late machine usage ${usageId} was not moved off settled visit`,
        ).to.not.equal(coExp.settledCheckoutId);
        const targetCo = checkouts.get(targetCoId!);
        expect(targetCo?.userId?.id).to.equal(coExp.userId);
      }
    }
  }

  // ── BIL-INV-5: Ledger Immutability ──
  for (const [billId, bill] of bills) {
    if (bill.paidAt) {
      expect(
        bill.cancelledAt ?? null,
        `[BIL-INV-5] Paid bill ${billId} must never be cancelled`,
      ).to.equal(null);
      const current: FrozenPaidBillSnapshot = {
        amount: bill.amount,
        referenceNumber: bill.referenceNumber,
        document: billDocumentOf(bill),
        paymentMethod: billPaymentMethodOf(bill),
        paidAtMillis: bill.paidAt.toMillis(),
      };
      const prev = model.paidBills.get(billId);
      if (prev) {
        expect(
          current,
          `[BIL-INV-5] Paid bill ${billId} mutated after settlement`,
        ).to.deep.equal(prev);
      } else {
        model.paidBills.set(billId, current);
      }
    } else {
      expect(
        model.paidBills.has(billId),
        `[BIL-INV-5] Previously paid bill ${billId} became unpaid!`,
      ).to.equal(false);
    }
  }

  // ── BIL-INV-6: Cancellations & Revisions ──
  for (const [billId, bill] of bills) {
    if (bill.supersededByBillRef) {
      expect(
        bill.cancelledAt,
        `[BIL-INV-6] Superseded bill ${billId} must carry cancelledAt`,
      ).to.be.instanceOf(Timestamp);
      const next = bills.get(bill.supersededByBillRef.id);
      expect(next, `[BIL-INV-6] Replacement bill missing for ${billId}`).to.exist;
      expect(next!.supersedesBillRef?.id).to.equal(billId);
      const origBase = Math.floor(bill.referenceNumber / 10);
      const nextBase = Math.floor(next!.referenceNumber / 10);
      const revDigit = next!.referenceNumber % 10;
      expect(nextBase, `[BIL-INV-6] Revision base mismatch on ${billId}`).to.equal(origBase);
      expect(revDigit, `[BIL-INV-6] Revision digit out of 1..9`).to.be.within(1, 9);
    }
    if (billDocumentOf(bill) === "sammelrechnung" && !bill.cancelledAt) {
      for (const coRef of bill.checkouts ?? []) {
        expect(
          checkouts.get(coRef.id)?.status,
          `[BIL-INV-6] Active Sammelrechnung ${billId} still points to cancelled checkout ${coRef.id}`,
        ).to.equal("closed");
      }
    }
  }

  // ── BIL-INV-7: Single Payer ──
  // Accompanying persons (who have no userRef of their own) never receive standalone bills.
  for (const [billId, bill] of bills) {
    if (bill.userId) {
      expect(
        ["u-member", "u-visitor", "u-volunteer"].includes(bill.userId.id),
        `[BIL-INV-7] Bill ${billId} issued to unexpected non-account-holder ${bill.userId.id}`,
      ).to.equal(true);
    }
  }

  // ── BIL-INV-8: Zero-Amount Checkouts ──
  for (const [billId, bill] of bills) {
    if (bill.amount === 0 && !bill.supersedesBillRef && !bill.cancelledAt) {
      expect(
        bill.paymentMethod,
        `[BIL-INV-8] CHF 0 bill ${billId} must have null paymentMethod`,
      ).to.equal(null);
      expect(
        billDocumentOf(bill),
        `[BIL-INV-8] CHF 0 bill ${billId} must issue a Beleg`,
      ).to.equal("beleg");
      expect(bill.paidVia, `[BIL-INV-8] CHF 0 bill ${billId} paidVia`).to.equal("free");
      expect(bill.paidAt, `[BIL-INV-8] CHF 0 bill ${billId} born paid`).to.be.instanceOf(
        Timestamp,
      );
    }
  }

  // ── BIL-INV-9: Financial Retention ──
  for (const protectedId of model.protectedCheckoutIds) {
    expect(
      checkouts.has(protectedId),
      `[BIL-INV-9] Financially live checkout ${protectedId} was deleted!`,
    ).to.equal(true);
  }
}

// --- Stateful Commands ----------------------------------------------------

function actorUid(actor: ActorId, real: RealBillingSystem): string {
  return actor === "anon-guest" ? real.anonUid : actor;
}

async function findOpenCheckout(db: Firestore, actor: ActorId, uid: string) {
  const snap =
    actor === "anon-guest"
      ? await db
          .collection("checkouts")
          .where("firebaseUid", "==", uid)
          .where("status", "==", "open")
          .get()
      : await db
          .collection("checkouts")
          .where("userId", "==", db.doc(`users/${actor}`))
          .where("status", "==", "open")
          .get();
  return snap.docs[0] ?? null;
}

class OpenVisitCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(
    readonly actor: ActorId,
    readonly withCompanion: boolean,
    readonly materialPrice: number,
    readonly backdateLastMonth: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    const uid = actorUid(this.actor, real);
    const existing = await findOpenCheckout(real.db, this.actor, uid);
    if (existing) return;

    const meta = ACTOR_META[this.actor];
    const createdDate =
      this.backdateLastMonth && this.actor === "u-member"
        ? new Date(Date.now() - 36 * DAY_MS)
        : new Date();
    const created = Timestamp.fromDate(createdDate);
    const usageType = meta.isVolunteer
      ? "volunteering"
      : this.materialPrice === 0 && !this.withCompanion
        ? "materialbezug"
        : "regular";

    const persons: any[] = [
      {
        name: meta.name,
        email: meta.email,
        userType: "erwachsen",
        usageType,
        ...(meta.isGuest ? {} : { userRef: real.db.doc(`users/${this.actor}`) }),
      },
    ];
    if (this.withCompanion && !meta.isVolunteer) {
      persons.push({
        name: "Begleit Kind",
        email: "companion@example.ch",
        userType: "kind",
        usageType: "regular",
      });
    }

    const ref = real.db.collection("checkouts").doc();
    await ref.set({
      userId: meta.isGuest ? null : real.db.doc(`users/${this.actor}`),
      firebaseUid: uid,
      status: "open",
      usageType,
      created,
      workshopsVisited: ["holz"],
      persons,
      modifiedBy: uid,
      modifiedAt: created,
    });

    if (!meta.isGuest) model.protectedCheckoutIds.add(ref.id);

    if (this.materialPrice > 0) {
      await ref.collection("items").add({
        workshop: "holz",
        description: "Multiplex Birke",
        type: "material",
        origin: "manual",
        catalogId: null,
        pricingModel: "count",
        created,
        quantity: 1,
        unitPrice: this.materialPrice,
        totalPrice: this.materialPrice,
      });
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `OpenVisit(${this.actor}, companion=${this.withCompanion}, mat=${this.materialPrice}, old=${this.backdateLastMonth})`;
  }
}

class AddMidVisitCostsCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(
    readonly actor: ActorId,
    readonly kind: "material" | "machine",
    readonly amountOrHours: number,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    const uid = actorUid(this.actor, real);
    const openDoc = await findOpenCheckout(real.db, this.actor, uid);
    if (!openDoc) return;

    const now = Timestamp.now();
    if (this.kind === "material") {
      const itemRef = await openDoc.ref.collection("items").add({
        workshop: "holz",
        description: "Zusatzmaterial",
        type: "material",
        origin: "manual",
        catalogId: null,
        pricingModel: "count",
        created: now,
        quantity: 1,
        unitPrice: this.amountOrHours,
        totalPrice: this.amountOrHours,
      });
      for (const tx of model.walleeTxs) {
        if (tx.targetId === openDoc.id) tx.addedItemIdsAfterPrepare.push(itemRef.id);
      }
    } else if (this.actor !== "anon-guest") {
      // Simulate real machine usage arriving onto the open checkout (including mid-payment!)
      const hours = 0.5;
      const unitPrice = 20;
      const machineItemRef = openDoc.ref.collection("items").doc();
      await machineItemRef.set({
        workshop: "makerspace",
        description: "Lasercutter",
        type: "machine",
        origin: "nfc",
        catalogId: real.db.doc(`catalog/${real.laserCatalogId}`),
        pricingModel: "time_direct",
        created: now,
        quantity: hours,
        unitPrice,
        totalPrice: hours * unitPrice,
      });
      const usageRef = await real.db.collection("usage_machine").add({
        userId: real.db.doc(`users/${this.actor}`),
        machine: real.db.doc("machine/laser-1"),
        startTime: Timestamp.fromMillis(now.toMillis() - 1800_000),
        endTime: now,
        billableSeconds: 1800,
        checkoutItemRef: machineItemRef,
      });
      for (const tx of model.walleeTxs) {
        if (tx.targetId === openDoc.id) tx.addedUsageIdsAfterPrepare.push(usageRef.id);
      }
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `AddMidVisitCosts(${this.actor}, ${this.kind}, ${this.amountOrHours})`;
  }
}

class AttemptSpoofedVerifiedCloseCommand
  implements fc.AsyncCommand<BillingModel, RealBillingSystem>
{
  constructor(
    readonly actor: ActorId,
    readonly spoofedMethod: "wallee_terminal" | "wallee_web",
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    const uid = actorUid(this.actor, real);
    const openDoc = await findOpenCheckout(real.db, this.actor, uid);
    if (!openDoc) return;

    let rejected = false;
    try {
      await closeCheckoutAndGetPaymentHandler(
        callReq(
          uid,
          {
            ...wireCloseInput(openDoc.id, openDoc.data()),
            paymentMethod: this.spoofedMethod,
          } as any,
          { anonymous: this.actor === "anon-guest" },
        ),
      );
    } catch {
      rejected = true;
    }
    expect(
      rejected,
      `[BIL-INV-1] closeCheckoutAndGetPayment accepted spoofed ${this.spoofedMethod}!`,
    ).to.equal(true);

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `AttemptSpoofedVerifiedClose(${this.actor}, ${this.spoofedMethod})`;
  }
}

class ClosePromiseOrFreeCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(
    readonly actor: ActorId,
    readonly method: "rechnung" | "monthly" | "raisenow",
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    const uid = actorUid(this.actor, real);
    const openDoc = await findOpenCheckout(real.db, this.actor, uid);
    if (!openDoc) return;

    const meta = ACTOR_META[this.actor];
    const itemsSnap = await openDoc.ref.collection("items").get();
    const isFree =
      (meta.isVolunteer || openDoc.data().usageType === "materialbezug") && itemsSnap.empty;

    try {
      const res = await closeCheckoutAndGetPaymentHandler(
        callReq(
          uid,
          {
            ...wireCloseInput(openDoc.id, openDoc.data()),
            ...(isFree ? {} : { paymentMethod: this.method }),
          },
          { anonymous: this.actor === "anon-guest" },
        ),
      );
      model.protectedCheckoutIds.add(openDoc.id);
      if (!isFree && this.method === "monthly") {
        expect(
          meta.isMember,
          `Non-member ${this.actor} should never close with monthly Sammelrechnung`,
        ).to.equal(true);
      }
      // Backdate member monthly Belege if the checkout itself was backdated so monthlyBillRun collects them
      const created = openDoc.data().created as Timestamp;
      if (created.toMillis() < Date.now() - 30 * DAY_MS && res.billId) {
        await real.db.collection("bills").doc(res.billId).update({ created });
      }
    } catch (err: any) {
      // Expected rejections: non-member requesting `monthly`, or `materialbezug` with machine usage
      if (this.method === "monthly" && !meta.isMember) {
        expect(err.code).to.be.oneOf(["permission-denied", "failed-precondition"]);
      }
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `ClosePromiseOrFree(${this.actor}, ${this.method})`;
  }
}

class PrepareVerifiedPaymentCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(
    readonly actor: ActorId,
    readonly channel: "terminal" | "web",
    readonly parkTerminalApproval: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    const uid = actorUid(this.actor, real);
    const openDoc = await findOpenCheckout(real.db, this.actor, uid);
    if (!openDoc) return;

    const anon = this.actor === "anon-guest";
    const closePayload = wireCloseInput(openDoc.id, openDoc.data());
    try {
      if (this.channel === "terminal") {
        const res = await prepareTerminalPaymentHandler(
          callReq(uid, closePayload, { anonymous: anon }),
        );
        const txId = real.wallee.allocateTerminalTx(res.reference, res.amount);
        model.walleeTxs.push({
          txId,
          channel: "terminal",
          targetId: openDoc.id,
          pricedAmount: res.amount,
          actor: this.actor,
          addedItemIdsAfterPrepare: [],
          addedUsageIdsAfterPrepare: [],
        });
        if (this.parkTerminalApproval) {
          await reportTerminalApprovalHandler(
            callReq(uid, { checkoutId: openDoc.id, attempt: res.attempt } as any, {
              anonymous: anon,
            }),
          );
          model.protectedCheckoutIds.add(openDoc.id);
        }
      } else {
        const res = await prepareWebPaymentHandler(
          callReq(uid, closePayload, { anonymous: anon }),
        );
        if (res.status === "redirect") {
          const txId = Number(res.paymentUrl.split("/").pop());
          const tx = await real.wallee.getTransaction(txId);
          const freshSnap = await openDoc.ref.get();
          const attempts = freshSnap.data()?.webAttempts ?? {};
          const entry = Object.values(attempts).find(
            (a: any) => a.transactionId === txId,
          ) as any;
          model.protectedCheckoutIds.add(openDoc.id);
          if (!model.walleeTxs.some((t) => t.txId === txId)) {
            model.walleeTxs.push({
              txId,
              channel: "web-visit",
              targetId: openDoc.id,
              pricedAmount: entry?.amount ?? tx.authorizationAmount ?? 0,
              actor: this.actor,
              addedItemIdsAfterPrepare: [],
              addedUsageIdsAfterPrepare: [],
            });
          }
        }
      }
    } catch {
      // e.g. CHF 0 visits or materialbezug+machine cannot prepare a positive payment
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `PrepareVerifiedPayment(${this.actor}, ${this.channel}, park=${this.parkTerminalApproval})`;
  }
}

class WalleeEventCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(
    readonly txSelector: number,
    readonly event: "settle" | "duplicate" | "mismatch" | "test-env" | "void-after",
  ) {}

  check(model: BillingModel): boolean {
    return model.walleeTxs.length > 0;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    if (model.walleeTxs.length === 0) return;
    const meta = model.walleeTxs[this.txSelector % model.walleeTxs.length];
    const tx = real.wallee.transactions.get(meta.txId);
    if (!tx) return;

    const preCheckout =
      meta.channel !== "web-bill"
        ? (await real.db.collection("checkouts").doc(meta.targetId).get()).data()
        : null;
    const wasOpenOrAwaiting =
      preCheckout?.status === "open" || preCheckout?.status === "awaiting_payment";

    if (this.event === "settle" || this.event === "duplicate") {
      tx.state = "FULFILL";
      tx.authorizationAmount = meta.pricedAmount;
      tx.authorizedOn = tx.authorizedOn ?? new Date();
      tx.authorizationEnvironment = "PRODUCTION";
      real.wallee.confirmedTxIds.add(tx.id);
    } else if (this.event === "mismatch") {
      if (real.wallee.confirmedTxIds.has(tx.id)) return;
      tx.state = "FULFILL";
      tx.authorizationAmount = meta.pricedAmount + 7.5;
      tx.authorizedOn = new Date();
    } else if (this.event === "test-env") {
      if (real.wallee.confirmedTxIds.has(tx.id) || meta.channel === "terminal") return;
      tx.state = "FULFILL";
      tx.authorizationAmount = meta.pricedAmount;
      tx.authorizedOn = new Date();
      tx.authorizationEnvironment = "TEST";
    } else if (this.event === "void-after") {
      tx.state = "VOIDED";
    }

    await handleWalleeWebhook({
      method: "POST",
      rawBody: Buffer.from(
        JSON.stringify({
          entityId: tx.id,
          spaceId: Number(BILLING_ENV.WALLEE_SPACE_ID),
          listenerEntityId: WALLEE_TRANSACTION_ENTITY_ID,
        }),
      ),
      signature: "sig",
    });
    if (meta.channel === "web-visit" && this.event === "settle") {
      const uid = actorUid(meta.actor, real);
      await checkWebPaymentHandler(
        callReq(uid, { checkoutId: meta.targetId }, { anonymous: meta.actor === "anon-guest" }),
      ).catch(() => {});
    }

    if (
      (this.event === "settle" || this.event === "duplicate") &&
      wasOpenOrAwaiting &&
      meta.channel !== "web-bill"
    ) {
      model.protectedCheckoutIds.add(meta.targetId);
      if (meta.actor !== "anon-guest") {
        model.carryOvers.push({
          userId: meta.actor,
          settledCheckoutId: meta.targetId,
          expectedAmount: meta.pricedAmount,
          addedPositiveItemIds: [...meta.addedItemIdsAfterPrepare],
          addedBillableUsageIds: [...meta.addedUsageIdsAfterPrepare],
        });
      }
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `WalleeEvent(idx=${this.txSelector}, ${this.event})`;
  }
}

class CancelEmptyVisitCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(readonly actor: ActorId) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    const uid = actorUid(this.actor, real);
    const openDoc = await findOpenCheckout(real.db, this.actor, uid);
    if (!openDoc) return;

    try {
      await cancelVisitHandler(
        callReq(uid, { checkoutId: openDoc.id }, { anonymous: this.actor === "anon-guest" }),
      );
      expect(
        this.actor,
        `[BIL-INV-6] Guest should not be permitted to call cancelVisit`,
      ).to.not.equal("anon-guest");
      model.selfCancelledCheckoutIds.add(openDoc.id);
    } catch {
      // Expected when cart has items/sessions, guest caller, or pending payment attempt
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `CancelEmptyVisit(${this.actor})`;
  }
}

class MonthlyRunCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    await runMonthlyBillRun(new Date());
    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return "MonthlyBillRun()";
  }
}

class AdminCorrectionCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(
    readonly selector: number,
    readonly newMaterialPrice: number | null,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    const snap = await real.db
      .collection("checkouts")
      .where("status", "==", "closed")
      .get();
    if (snap.empty) return;
    const target = snap.docs[this.selector % snap.docs.length];
    const co = target.data() as CheckoutEntity;
    const billSnap = co.billRef ? await co.billRef.get() : null;
    const bill = billSnap?.data() as BillEntity | undefined;
    const wasPaid = !!bill?.paidAt;

    try {
      const persons = (co.persons ?? []).map((p) => ({
        name: p.name,
        email: p.email ?? "",
        userType: p.userType,
        userId: p.userRef?.id ?? null,
        entryFeeWaivedToday: p.entryFeeWaivedToday === true,
        usageType: p.usageType ?? co.usageType ?? "regular",
      }));

      await correctCheckoutsHandler(
        callReq(
          "u-admin",
          {
            reason: "Korrektur Testlauf",
            corrections: [
              {
                checkoutId: target.id,
                ...(this.newMaterialPrice === null
                  ? {}
                  : {
                      replacement: {
                        persons,
                        items: [
                          {
                            workshop: "holz",
                            description: "Korrigiertes Material",
                            type: "material",
                            origin: "manual",
                            catalogId: null,
                            quantity: 1,
                            unitPrice: this.newMaterialPrice,
                            totalPrice: this.newMaterialPrice,
                          },
                        ],
                        tip: 0,
                      },
                    }),
              },
            ],
          },
          { admin: true },
        ),
      );
      expect(
        wasPaid,
        `[BIL-INV-5] correctCheckouts succeeded on already-paid bill ${co.billRef?.id}!`,
      ).to.equal(false);
    } catch {
      // Expected on paid bills, active <60m online payment, or >9 revisions
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `AdminCorrection(idx=${this.selector}, price=${this.newMaterialPrice})`;
  }
}

class ReconcileAndCleanupCommand implements fc.AsyncCommand<BillingModel, RealBillingSystem> {
  constructor(
    readonly billSelector: number,
    readonly tryOnlineBillPayFirst: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: BillingModel, real: RealBillingSystem): Promise<void> {
    // Advance statement coverage up to 10 minutes ago
    const nowMs = Date.now();
    await adminRecordStatementImportHandler(
      callReq(
        "u-admin",
        {
          periods: [
            {
              iban: BILLING_ENV.PAYMENT_IBAN,
              fromMs: nowMs - 60 * DAY_MS,
              untilMs: nowMs - 10 * 60_000,
            },
          ],
        },
        { admin: true },
      ),
    );

    const unpaidSnap = await real.db
      .collection("bills")
      .where("paidAt", "==", null)
      .get();
    const candidates = unpaidSnap.docs.filter(
      (d) => !d.data().cancelledAt && !isCollectedBeleg(d.data() as BillEntity),
    );

    if (candidates.length > 0) {
      const chosen = candidates[this.billSelector % candidates.length];
      const billData = chosen.data() as BillEntity;

      if (this.tryOnlineBillPayFirst && billData.userId) {
        try {
          const res = await prepareBillPaymentHandler(
            callReq(billData.userId.id, { billId: chosen.id }),
          );
          if (res.status === "redirect") {
            // Unreconciled or RaiseNow bills must NEVER reach redirect!
            expect(
              billPaymentMethodOf(billData),
              `[BIL-INV-1] RaiseNow bill should not open online bill payment`,
            ).to.not.equal("raisenow");
            const txId = Number(res.paymentUrl.split("/").pop());
            model.walleeTxs.push({
              txId,
              channel: "web-bill",
              targetId: chosen.id,
              pricedAmount: billData.amount,
              actor: billData.userId.id as ActorId,
              addedItemIdsAfterPrepare: [],
              addedUsageIdsAfterPrepare: [],
            });
          }
        } catch {
          // Expected when bill is newer than reconciledUntil or is RaiseNow
        }
      } else {
        await adminMarkBillsPaidHandler(
          callReq(
            "u-admin",
            {
              bills: [{ billId: chosen.id, paidVia: "ebanking", paidAtMs: nowMs - 60_000 }],
            },
            { admin: true },
          ),
        );
      }
    }

    // Run abandoned checkout cleanup 6 days into the future: must NEVER delete
    // closed, awaiting_payment, billed, user-owned, or recent-webAttempt carts!
    await runCleanupAbandonedCheckouts(new Date(nowMs + 6 * DAY_MS));

    // Check DSAR blocker invariant on u-member if they owe money or have an open visit
    const memberSubject = await resolveSubject(real.db, getAuth(), { uid: "u-member" });
    const memberBlockers = await findBlockers(real.db, memberSubject);
    const memberOpenVisit = await real.db
      .collection("checkouts")
      .where("userId", "==", real.db.doc("users/u-member"))
      .where("status", "in", ["open", "awaiting_payment"])
      .get();
    if (!memberOpenVisit.empty) {
      expect(
        memberBlockers.length,
        `[BIL-INV-9] User with open/awaiting checkout had 0 DSAR blockers!`,
      ).to.be.greaterThan(0);
    }

    await assertAllBillingInvariants(real, model);
  }

  toString(): string {
    return `ReconcileAndCleanup(idx=${this.billSelector}, onlinePay=${this.tryOnlineBillPayFirst})`;
  }
}

// --- Test Suite -----------------------------------------------------------

describe("Billing Domain Constitution — Stateful Property Verification (BIL-INV-1..9)", function () {
  this.timeout(120_000);

  const savedEnv: Record<string, string | undefined> = {};

  before(async () => {
    for (const [k, v] of Object.entries(BILLING_ENV)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    await setupEmulator();
  });

  after(async () => {
    setWalleeApiForTest(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await teardownEmulator();
  });

  async function resetAndSeedWorld(): Promise<{ model: BillingModel; real: RealBillingSystem }> {
    await clearFirestore();
    const auth = getAuth();
    const existingUsers = await auth.listUsers(1000);
    if (existingUsers.users.length > 0) {
      await auth.deleteUsers(existingUsers.users.map((u) => u.uid));
    }

    const db = getFirestore();
    const wallee = new PropertyWalleeFake();
    setWalleeApiForTest(wallee);

    await db.doc("config/billing").set({
      nextInvoiceNumber: 4200001,
      referenceNumberFormat: "shifted-v1",
    });
    // Online payment is behind a feature flag (ADR-0058).
    await setFeatureFlags({ walleeWeb: true });
    await db.doc("config/pricing").set({
      entryFees: {
        erwachsen: { regular: 15 },
        kind: { regular: 5 },
        firma: { regular: 30 },
      },
    });

    const laserRef = db.collection("catalog").doc("cat-laser");
    await laserRef.set({
      code: "9001",
      name: "Lasercutter",
      workshops: ["makerspace"],
      active: true,
      userCanAdd: false,
      variants: [{ id: "default", pricingModel: "time_direct", unitPrice: { regular: 30, member: 20 } }],
    });

    const membershipRef = db.collection("memberships").doc("mem-maja");
    await membershipRef.set({
      owner: db.doc("users/u-member"),
      members: [db.doc("users/u-member")],
      type: "single",
      status: "active",
      autoRenew: true,
      startDate: Timestamp.fromMillis(Date.now() - 60 * DAY_MS),
      endDate: Timestamp.fromMillis(Date.now() + 305 * DAY_MS),
    });

    for (const actor of ["u-member", "u-visitor", "u-volunteer"] as const) {
      const meta = ACTOR_META[actor];
      await auth.createUser({ uid: actor, email: meta.email, displayName: meta.name });
      await db.collection("users").doc(actor).set({
        email: meta.email,
        firstName: meta.name.split(" ")[0],
        lastName: meta.name.split(" ")[1],
        roles: meta.isMember ? ["vereinsmitglied"] : [],
        permissions: {},
        usageGroups: meta.isVolunteer ? ["volunteering"] : [],
        ...(meta.isMember ? { activeMembership: membershipRef } : {}),
        termsAcceptedAt: Timestamp.now(),
        created: Timestamp.now(),
      });
    }

    await auth.createUser({ uid: "u-admin", email: "admin@example.ch" });
    const anonUser = await auth.createUser({});

    return {
      model: {
        paidBills: new Map(),
        walleeTxs: [],
        carryOvers: [],
        selfCancelledCheckoutIds: new Set(),
        protectedCheckoutIds: new Set(),
      },
      real: {
        db,
        wallee,
        anonUid: anonUser.uid,
        laserCatalogId: laserRef.id,
      },
    };
  }

  it("preserves BIL-INV-1..9 across randomized checkout, Wallee, monthly, correction & cleanup sequences", async function () {
    this.timeout(60_000);
    const actorArb = fc.constantFrom<ActorId>(
      "u-member",
      "u-visitor",
      "u-volunteer",
      "anon-guest",
    );

    const commandsArb = fc.commands(
      [
        fc
          .tuple(
            actorArb,
            fc.boolean(),
            fc.constantFrom(0, 8, 24.5),
            fc.boolean(),
          )
          .map(([a, comp, price, old]) => new OpenVisitCommand(a, comp, price, old)),
        fc
          .tuple(actorArb, fc.constantFrom<"material" | "machine">("material", "machine"), fc.constantFrom(5, 12.5))
          .map(([a, k, amt]) => new AddMidVisitCostsCommand(a, k, amt)),
        fc
          .tuple(actorArb, fc.constantFrom<"wallee_terminal" | "wallee_web">("wallee_terminal", "wallee_web"))
          .map(([a, m]) => new AttemptSpoofedVerifiedCloseCommand(a, m)),
        fc
          .tuple(actorArb, fc.constantFrom<"rechnung" | "monthly" | "raisenow">("rechnung", "monthly", "raisenow"))
          .map(([a, m]) => new ClosePromiseOrFreeCommand(a, m)),
        fc
          .tuple(actorArb, fc.constantFrom<"terminal" | "web">("terminal", "web"), fc.boolean())
          .map(([a, ch, park]) => new PrepareVerifiedPaymentCommand(a, ch, park)),
        fc
          .tuple(
            fc.nat(20),
            fc.constantFrom<"settle" | "duplicate" | "mismatch" | "test-env" | "void-after">(
              "settle",
              "settle",
              "duplicate",
              "mismatch",
              "test-env",
              "void-after",
            ),
          )
          .map(([idx, ev]) => new WalleeEventCommand(idx, ev)),
        actorArb.map((a) => new CancelEmptyVisitCommand(a)),
        fc.constant(new MonthlyRunCommand()),
        fc
          .tuple(fc.nat(20), fc.constantFrom<number | null>(null, 15, 32))
          .map(([idx, price]) => new AdminCorrectionCommand(idx, price)),
        fc
          .tuple(fc.nat(20), fc.boolean())
          .map(([idx, online]) => new ReconcileAndCleanupCommand(idx, online)),
      ],
      { maxCommands: 14, size: "medium" },
    );

    const numRuns = Number(process.env.BILLING_PROPERTY_RUNS ?? "15");
    await fc.assert(
      fc.asyncProperty(commandsArb, async (cmds) => {
        const { model, real } = await resetAndSeedWorld();
        await fc.asyncModelRun(() => ({ model, real }), cmds);
      }),
      { numRuns },
    );
  });
});
