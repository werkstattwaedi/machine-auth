// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * @fileoverview Paying on Wallee's payment page (ADR-0056) against the
 * Firestore emulator: the three callables, the settlement of visits and
 * bills, the webhook and the nightly reconcile. Wallee is a fake whose
 * transactions the tests move through the states the spike saw.
 */

process.env.FUNCTIONS_EMULATOR = "true";
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT ?? "oww-maco";

// Pinned per test: all integration files share one process. No terminal
// here, so everything below also shows that online payment needs none.
const ENV: Record<string, string> = {
  PAYMENT_METHODS_KIOSK: "rechnung,monthly",
  PAYMENT_METHODS_WEB: "wallee_web,rechnung,monthly",
  WALLEE_SPACE_ID: "100",
  WALLEE_USER_ID: "200",
  WALLEE_TERMINAL_ID: "",
  WALLEE_REFERENCE_PREFIX: "P",
  CHECKOUT_DOMAIN: "checkout.example.ch",
  PAYMENT_IBAN: "CH56 0000 0000 0000 0000 0",
  PAYMENT_RECIPIENT_NAME: "Test Recipient",
  PAYMENT_RECIPIENT_STREET: "Teststrasse 1",
  PAYMENT_RECIPIENT_POSTAL_CODE: "8820",
  PAYMENT_RECIPIENT_CITY: "Wädenswil",
  PAYMENT_RECIPIENT_COUNTRY: "CH",
  PAYMENT_CURRENCY: "CHF",
  RAISENOW_PAYLINK_SOLUTION_ID: "test-solution",
};

import { expect } from "chai";
import * as sinon from "sinon";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { parseWebPaymentReference } from "@oww/shared";
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getFirestore,
  setFeatureFlags,
} from "../emulator-helper";
import {
  MAX_WEB_ATTEMPTS,
  checkWebPaymentHandler,
  prepareBillPaymentHandler,
  prepareWebPaymentHandler,
} from "../../src/invoice/web_payment";
import {
  UNCONFIRMED_GRACE_MS,
  alertUnconfirmedApprovals,
  prepareTerminalPaymentHandler,
} from "../../src/invoice/terminal_payment";
import { cancelVisitHandler } from "../../src/checkout/cancel_visit";
import {
  JUST_PAID_WINDOW_MS,
  closeCheckoutAndGetPaymentHandler,
} from "../../src/invoice/close_checkout_and_get_payment";
import { adminMarkBillsPaidHandler } from "../../src/invoice/mark_bills_paid";
import { handleBillUpdated, isCommittedAtClose } from "../../src/invoice/bill_triggers";
import { findBlockers } from "../../src/privacy/blockers";
import {
  handleWalleeWebhook,
  runReconcileTerminalPayments,
} from "../../src/payments/wallee_webhook";
import {
  setWalleeApiForTest,
  walleeApi,
  walleeListenerName,
  type NewWebTransaction,
  type WalleeApi,
  type WalleeTransaction,
} from "../../src/payments/wallee";
import type {
  CheckoutEntity,
  CheckoutPersonEntity,
} from "../../src/types/firestore_entities";
import type { BillEntity } from "../../src/invoice/types";

const OWNER = "web-owner";
const DAY_MS = 24 * 60 * 60 * 1000;

const ADULT: CheckoutPersonEntity = {
  name: "Alice Adult",
  email: "alice@example.com",
  userType: "erwachsen",
};

class FakeWallee implements WalleeApi {
  transactions = new Map<number, WalleeTransaction>();
  created: (NewWebTransaction & { id: number })[] = [];
  createFails = false;
  searchFinds = true;
  /** Runs after Wallee created a transaction, before we learn its id. */
  onCreate: (() => Promise<unknown>) | null = null;
  private nextId = 9001;

  async getTransaction(id: number) {
    const t = this.transactions.get(id);
    if (!t) throw new Error(`no transaction ${id}`);
    return t;
  }
  async searchPaidTerminalTransactions(): Promise<WalleeTransaction[]> {
    throw new Error("no terminal configured");
  }
  async searchPaidWebTransactions() {
    if (!this.searchFinds) return [];
    return [...this.transactions.values()].filter((t) => ["COMPLETED", "FULFILL"].includes(t.state));
  }
  async createWebTransaction(transaction: NewWebTransaction) {
    if (this.createFails) throw new Error("wallee unreachable");
    const id = this.nextId++;
    this.created.push({ ...transaction, id });
    this.transactions.set(id, {
      id,
      state: "PENDING",
      authorizationAmount: 0,
      currency: "CHF",
      authorizedOn: null,
      merchantReference: transaction.reference,
      userInterfaceType: "PAYMENT_PAGE",
      terminalId: null,
      authorizationEnvironment: null,
      paymentBrand: null,
    });
    await this.onCreate?.();
    return this.transactions.get(id)!;
  }
  async getPaymentPageUrl(id: number) {
    return `https://pay.test/${id}`;
  }
  async getCustomerReceiptText(): Promise<string | null> {
    throw new Error("terminal only");
  }
  async isSignatureValid() {
    return true;
  }
  async listWebhookListeners() {
    return [
      { id: 1, name: walleeListenerName(process.env.GCLOUD_PROJECT ?? ""), state: "ACTIVE" },
    ];
  }

  move(id: number, state: string) {
    this.transactions.set(id, { ...this.transactions.get(id)!, state });
  }
  pay(id: number, extra: Partial<WalleeTransaction> = {}) {
    const amount = this.created.find((c) => c.id === id)!.amount;
    this.transactions.set(id, {
      ...this.transactions.get(id)!,
      state: "FULFILL",
      authorizationAmount: amount,
      authorizedOn: new Date("2026-12-20T10:00:00Z"),
      authorizationEnvironment: "PRODUCTION",
      paymentBrand: "TWINT",
      ...extra,
    });
  }
}

let wallee: FakeWallee;

function request<T>(data: T, uid = OWNER, token: object = {}): CallableRequest<T> {
  return { data, auth: { uid, token }, rawRequest: {}, acceptsStreaming: false } as never;
}
const anonToken = { firebase: { sign_in_provider: "anonymous" } };
const kioskToken = { actsAs: OWNER, elevatedUntil: Date.now() + DAY_MS };

const wirePersons = [
  { name: ADULT.name, email: ADULT.email, userType: ADULT.userType, userId: OWNER, usageType: "regular" },
];
const visitInput = (checkoutId: string, tip = 0) => ({
  checkoutId,
  persons: wirePersons,
  summary: { totalPrice: 0, entryFees: 0, machineCost: 0, materialCost: 0, tip, discountAmount: 0 },
});

const prepare = (id = "co1", tip = 0) => prepareWebPaymentHandler(request(visitInput(id, tip)));
const prepareBill = (billId = "b1", uid = OWNER) => prepareBillPaymentHandler(request({ billId }, uid));
const check = (data: { checkoutId: string } | { billId: string }, uid = OWNER) =>
  checkWebPaymentHandler(request(data, uid));

const page = (id: number) => ({ status: "redirect", paymentUrl: `https://pay.test/${id}` });

const deliver = async (entityId: number) =>
  (
    await handleWalleeWebhook({
      method: "POST",
      signature: "s",
      rawBody: Buffer.from(
        JSON.stringify({ entityId, spaceId: 100, listenerEntityId: 1472041829003 }),
      ),
    })
  ).body;

/** The person left the payment page longer ago than they could have paid. */
const openedLongAgo = () =>
  getFirestore()
    .doc("checkouts/co1")
    .update({
      "webAttempts.1.createdAt": Timestamp.fromMillis(Date.now() - JUST_PAID_WINDOW_MS - 1000),
    });

const itemsCol = (id: string) =>
  getFirestore().collection("checkouts").doc(id).collection("items");

/** An open visit of OWNER with one CHF 10 item: CHF 25 with the fee. */
async function seedVisit(id = "co1", extra: Record<string, unknown> = {}) {
  const db = getFirestore();
  await db.doc(`checkouts/${id}`).set({
    userId: db.doc(`users/${OWNER}`),
    status: "open",
    usageType: "regular",
    created: Timestamp.now(),
    workshopsVisited: ["holz"],
    persons: [ADULT],
    modifiedBy: OWNER,
    modifiedAt: Timestamp.now(),
    ...extra,
  });
  await itemsCol(id).doc("i0").set({
    workshop: "holz",
    description: "Brett",
    origin: "manual",
    catalogId: null,
    created: Timestamp.now(),
    quantity: 1,
    unitPrice: 10,
    totalPrice: 10,
  });
}

/** An unpaid QR bill from two weeks ago; the import covers up to a week ago. */
async function seedBill(id = "b1", extra: Record<string, unknown> = {}) {
  const db = getFirestore();
  const created = Timestamp.fromMillis(Date.now() - 14 * DAY_MS);
  await db.doc(`bills/${id}`).set({
    userId: db.doc(`users/${OWNER}`),
    checkouts: [],
    referenceNumber: 42000010,
    amount: 40,
    currency: "CHF",
    storagePath: null,
    created,
    paidAt: null,
    paidVia: null,
    paymentMethod: "rechnung",
    document: "rechnung",
    kind: "invoice",
    paymentMethodConfirmationTime: created,
    paymentMethodConfirmationSource: "user",
    emailSentAt: created,
    ...extra,
  });
}

const checkout = async (id = "co1") =>
  (await getFirestore().doc(`checkouts/${id}`).get()).data() as CheckoutEntity;
const bill = async (id = "b1") =>
  (await getFirestore().doc(`bills/${id}`).get()).data() as BillEntity;
const bills = async () =>
  (await getFirestore().collection("bills").get()).docs.map((d) => d.data() as BillEntity);
const alerts = async () =>
  (await getFirestore().collection("terminalPaymentAlerts").get()).docs.map((d) => d.id).sort();

async function expectRejects(p: Promise<unknown>, code: string, reason?: string) {
  try {
    await p;
  } catch (err) {
    const e = err as { code?: string; details?: { reason?: string } };
    expect(e.code).to.equal(code);
    if (reason) expect(e.details?.reason).to.equal(reason);
    return;
  }
  expect.fail(`expected ${code}`);
}

describe("Wallee online payment (Integration)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  before(async function () {
    this.timeout(20000);
    await setupEmulator();
  });
  after(async () => {
    setWalleeApiForTest(null);
    await teardownEmulator();
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    await clearFirestore();
    const db = getFirestore();
    await db.doc("config/pricing").set({
      workshops: { holz: { label: "Holzwerkstatt", order: 1 } },
      entryFees: { erwachsen: { regular: 15 }, kind: { regular: 7.5 }, firma: { regular: 30 } },
    });
    await setFeatureFlags({ walleeWeb: true });
    await db.doc("config/paymentImport").set({
      reconciledUntil: Timestamp.fromMillis(Date.now() - 7 * DAY_MS),
    });
    for (const uid of [OWNER, "someone-else"]) {
      await db.doc(`users/${uid}`).set({
        created: Timestamp.now(),
        firstName: "Alice",
        lastName: "Adult",
        email: `${uid}@example.com`,
        permissions: {},
        roles: [],
        userType: "erwachsen",
      });
    }
    wallee = new FakeWallee();
    setWalleeApiForTest(wallee);
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe("its feature flag (ADR-0058)", () => {
    it("refuses to start while off, unless on for the person", async () => {
      await seedVisit();
      await setFeatureFlags({});
      await expectRejects(prepare(), "failed-precondition");
      expect(wallee.created).to.have.length(0);
      await setFeatureFlags({ walleeWeb: true }, OWNER);
      expect(await prepare()).to.deep.equal(page(9001));
    });

    it("refuses a person it is off for while everyone has it", async () => {
      await seedBill();
      await setFeatureFlags({ walleeWeb: false }, OWNER);
      await expectRejects(prepareBill(), "failed-precondition");
      expect(wallee.created).to.have.length(0);
    });

    for (const [target, seed, start, whenApproved] of [
      ["visit", () => seedVisit(), () => prepare(), { status: "paid" }],
      ["bill", () => seedBill(), () => prepareBill(), page(9001)],
    ] as const) {
      it(`switched off, a ${target}'s unpaid page isn't reopened`, async () => {
        await seed();
        await start();
        await setFeatureFlags({});
        await expectRejects(start(), "failed-precondition");
        expect(wallee.created).to.have.length(1);
      });

      it(`switched off, a ${target} already paid for still says so`, async () => {
        await seed();
        await start();
        await setFeatureFlags({});
        wallee.pay(9001, { state: "AUTHORIZED" });
        expect(await start()).to.deep.equal(whenApproved);
        wallee.pay(9001);
        expect(await start()).to.deep.equal({ status: "paid" });
        expect(wallee.created).to.have.length(1);
      });
    }

    it("still settles a payment started before it was switched off", async () => {
      await seedVisit();
      await prepare();
      await setFeatureFlags({ walleeWeb: false });
      wallee.pay(9001);
      await deliver(9001);
      expect((await checkout()).status).to.equal("closed");
      expect(await bills()).to.have.length(1);
    });
  });

  describe("a visit", () => {
    it("is priced, sent to Wallee's page and closed with a paid Quittung", async () => {
      await seedVisit();
      expect(await prepare("co1", 2.5)).to.deep.equal(page(9001));
      expect(wallee.created).to.deep.equal([
        {
          id: 9001,
          reference: "P-web-co1-1",
          amount: 27.5,
          lineItemName: "Werkstattbesuch",
          returnUrl: "https://checkout.example.ch/checkout?payment=return",
        },
      ]);
      const open = await checkout();
      expect(open.status).to.equal("open");
      expect(open.webAttempts?.["1"]).to.include({ transactionId: 9001, amount: 27.5 });
      expect(await bills()).to.have.length(0);

      wallee.pay(9001);
      expect(await deliver(9001)).to.equal("settled");
      const closed = await checkout();
      expect(closed).to.include({
        status: "closed",
        paymentMethod: "wallee_web",
        walleeTransactionId: 9001,
        modifiedBy: OWNER,
      });
      expect(closed).to.not.have.property("webAttempts");
      const [minted] = await bills();
      expect(minted).to.include({
        amount: 27.5,
        paidVia: "wallee_web",
        paymentMethod: "wallee_web",
        document: "quittung",
        paymentMethodConfirmationSource: "online",
        walleeTransactionId: 9001,
        walleePaymentBrand: "TWINT",
        walleeReceiptText: null,
      });
      expect(isCommittedAtClose(minted)).to.equal(true);
      expect(await alerts()).to.deep.equal([]);
      expect(await prepare()).to.deep.equal({ status: "paid" });
    });

    it("settles once when the webhook, the return and the reconcile race", async () => {
      await seedVisit();
      await prepare();
      wallee.pay(9001);
      const [status] = await Promise.all([
        check({ checkoutId: "co1" }),
        deliver(9001),
        deliver(9001),
        check({ checkoutId: "co1" }),
        runReconcileTerminalPayments(),
      ]);
      expect(status).to.deep.equal({
        status: "paid",
        amount: 25,
        tip: 0,
        payerEmail: "alice@example.com",
      });
      expect(await bills()).to.have.length(1);
      expect(await deliver(9001)).to.equal("already-settled");
      expect(await alerts()).to.deep.equal([]);
    });

    it("tells the returning person where the payment stands", async () => {
      await seedVisit();
      expect(await check({ checkoutId: "co1" })).to.deep.equal({ status: "none" });
      await prepare("co1", 3);
      const details = { amount: 28, tip: 3, payerEmail: "alice@example.com" };
      for (const state of ["PENDING", "CONFIRMED", "PROCESSING"]) {
        wallee.pay(9001, { state });
        expect(await check({ checkoutId: "co1" }), state).to.deep.equal({ status: "pending", ...details });
      }
      wallee.move(9001, "FAILED");
      expect(await check({ checkoutId: "co1" })).to.deep.equal({ status: "failed", ...details });
      expect((await checkout()).status).to.equal("open");

      // Closed another way: nothing online was paid.
      await closeCheckoutAndGetPaymentHandler(
        request({ ...visitInput("co1"), paymentMethod: "rechnung" }) as never,
      );
      expect(await check({ checkoutId: "co1" })).to.deep.equal({ status: "none" });
    });

    it("sends an unfinished payment back to the same page", async () => {
      await seedVisit();
      await prepare();
      wallee.move(9001, "PROCESSING");
      expect(await prepare()).to.deep.equal(page(9001));
      expect(wallee.created).to.have.length(1);
      expect((await checkout()).webAttemptCount).to.equal(1);
    });

    it("starts a new payment when the content changed or the last one failed", async () => {
      await seedVisit();
      await prepare();
      expect(await prepare("co1", 5)).to.deep.equal(page(9002));
      await itemsCol("co1").doc("i0").update({ description: "Anderes Brett" });
      expect(await prepare("co1", 5)).to.deep.equal(page(9003));
      wallee.move(9003, "FAILED");
      expect(await prepare("co1", 5)).to.deep.equal(page(9004));
      expect(wallee.created[3].reference).to.equal("P-web-co1-4");

      // The first page is paid after all, then the last one as well.
      wallee.pay(9001);
      wallee.pay(9004);
      expect(await deliver(9001)).to.equal("settled");
      expect((await checkout()).summary?.tip).to.equal(0);
      expect(await deliver(9004)).to.equal("double-charge");
      expect(await deliver(9004)).to.equal("double-charge");
      expect(await bills()).to.have.length(1);
      expect(await alerts()).to.deep.equal(["9001_checkout-changed", "9004_double-charge"]);
    });

    it("answers for the payment the person was sent to last", async () => {
      await seedVisit();
      await prepare("co1", 1);
      await prepare("co1", 2);
      wallee.move(9002, "FAILED");
      expect(await prepare("co1", 1)).to.deep.equal(page(9001));
      wallee.move(9001, "FAILED");
      expect(await check({ checkoutId: "co1" })).to.include({ status: "failed", amount: 26, tip: 1 });
    });

    it("answers for an approved payment even when another page was opened since", async () => {
      await seedVisit();
      await prepare("co1", 1);
      await prepare("co1", 2);
      wallee.pay(9001, { state: "AUTHORIZED" });
      expect(await check({ checkoutId: "co1" })).to.include({ status: "approved", amount: 26, tip: 1 });
    });

    it("moves material added while the page was open to a new visit, with the same people", async () => {
      const child = { ...ADULT, name: "Kim Kind", userType: "kind" as const, usageType: "regular" as const };
      const parent = { ...ADULT, usageType: "materialbezug" as const };
      await seedVisit("co1", { persons: [parent, child] });
      const persons = [
        { ...wirePersons[0], usageType: "materialbezug" },
        { name: child.name, email: child.email, userType: "kind", userId: null, usageType: "regular" },
      ];
      const pay = (id: string) =>
        prepareWebPaymentHandler(request({ ...visitInput(id), persons } as never));
      await pay("co1");
      await itemsCol("co1").doc("new").set({
        ...(await itemsCol("co1").doc("i0").get()).data(),
        description: "Leim",
        workshop: "metall",
        totalPrice: 4,
        unitPrice: 4,
      });
      wallee.pay(9001);
      expect(await deliver(9001)).to.equal("settled");
      expect((await itemsCol("co1").doc("new").get()).exists).to.equal(false);

      const open = await getFirestore().collection("checkouts").where("status", "==", "open").get();
      expect(open.size).to.equal(1);
      const next = open.docs[0];
      expect(next.data()).to.deep.include({
        workshopsVisited: ["metall"],
        created: (await checkout()).created,
      });
      expect(next.get("persons").map((p: CheckoutPersonEntity) => [p.name, p.usageType])).to.deep.equal([
        [ADULT.name, "materialbezug"],
        ["Kim Kind", "regular"],
      ]);
      expect((await itemsCol(next.id).doc("new").get()).data()).to.include({ description: "Leim" });
      expect(await alerts()).to.deep.equal([]);
      // Only the glue: the child's usage fee is paid for today.
      await pay(next.id);
      expect(wallee.created[1].amount).to.equal(4);
    });

    it("moves machine time used while the page was open to a new visit", async () => {
      await seedVisit();
      const db = getFirestore();
      const machineRow = itemsCol("co1").doc("m0");
      await prepare();
      await machineRow.set({
        workshop: "holz",
        description: "Fräse",
        type: "machine",
        origin: "nfc",
        catalogId: db.doc("catalog/fraese"),
        created: Timestamp.now(),
        quantity: 1,
        unitPrice: 20,
        totalPrice: 20,
      });
      const usage = db.doc("usage_machine/late");
      await usage.set({
        checkoutItemRef: machineRow,
        startTime: Timestamp.now(),
        endTime: Timestamp.now(),
        billableSeconds: 3600,
      });
      wallee.pay(9001);
      expect(await deliver(9001)).to.equal("settled");
      expect((await machineRow.get()).exists).to.equal(false);
      const row = (await usage.get()).get("checkoutItemRef");
      expect((await row.get()).data()).to.include({ quantity: 1, totalPrice: 20 });
      expect((await checkout(row.parent.parent.id)).status).to.equal("open");
      expect((await db.collection("terminalPaymentAlerts").get()).size).to.equal(0);
    });

    it("books an earlier payment instead of charging again", async () => {
      await seedVisit();
      await prepare();
      await prepare("co1", 5);
      wallee.pay(9001);
      expect(await prepare("co1", 5)).to.deep.equal({ status: "paid" });
      expect(wallee.created).to.have.length(2);
      expect((await checkout()).status).to.equal("closed");
    });

    it("doesn't charge again for an approved payment, even when the visit changed", async () => {
      await seedVisit();
      await prepare();
      wallee.pay(9001, { state: "AUTHORIZED" });
      for (let i = 0; i < 2; i++) {
        expect(await prepare("co1", 5)).to.deep.equal({ status: "paid" });
      }
      expect(wallee.created).to.have.length(1);
    });

    for (const [name, learn] of [
      ["the person's return", () => check({ checkoutId: "co1" })],
      ["the webhook", () => deliver(9001)],
    ] as const) {
      it(`approved, it awaits the money without a bill: ${name}`, async () => {
        await seedVisit();
        await prepare("co1", 3);
        wallee.pay(9001, { state: "AUTHORIZED" });
        await learn();
        expect(await checkout()).to.include({ status: "awaiting_payment" });
        expect((await checkout()).webApproval?.attempt).to.equal(1);
        // No bill: nothing makes or mails a Quittung.
        expect(await bills()).to.have.length(0);
        const answer = { status: "approved", amount: 28, tip: 3, payerEmail: "alice@example.com" };
        expect(await check({ checkoutId: "co1" })).to.deep.equal(answer);

        wallee.pay(9001);
        expect(await deliver(9001)).to.equal("settled");
        expect(await bills()).to.have.length(1);
        expect((await checkout()).status).to.equal("closed");
        expect(await checkout()).to.not.have.any.keys("webApproval", "webAttempts");
        // A late word of the approval changes nothing any more.
        wallee.move(9001, "AUTHORIZED");
        await deliver(9001);
        expect((await checkout()).status).to.equal("closed");
        expect(await check({ checkoutId: "co1" })).to.include({ status: "paid", amount: 28 });
      });
    }

    it("alerts an approval whose money never comes, and doesn't reopen the visit", async () => {
      await seedVisit();
      await prepare();
      wallee.pay(9001, { state: "AUTHORIZED" });
      await deliver(9001);
      wallee.move(9001, "VOIDED");
      await deliver(9001);
      expect((await check({ checkoutId: "co1" })).status).to.equal("approved");
      expect((await checkout()).status).to.equal("awaiting_payment");
      expect(await alertUnconfirmedApprovals()).to.deep.equal([]);
      const later = new Date(Date.now() + UNCONFIRMED_GRACE_MS + 1000);
      expect(await alertUnconfirmedApprovals(later)).to.deep.equal(["co1"]);
      expect(await alertUnconfirmedApprovals(later)).to.deep.equal([]);
    });

    it("keeps the approval while Wallee can't be asked", async () => {
      await seedVisit();
      await prepare();
      wallee.pay(9001, { state: "AUTHORIZED" });
      await deliver(9001);
      wallee.transactions.clear();
      expect((await check({ checkoutId: "co1" })).status).to.equal("approved");
    });

    it("books what was paid when the visit changed meanwhile", async () => {
      await seedVisit();
      await prepare();
      await itemsCol("co1").doc("i0").update({ quantity: 3, totalPrice: 30 });
      wallee.pay(9001);
      expect(await deliver(9001)).to.equal("settled");
      expect((await itemsCol("co1").doc("i0").get()).data()).to.include({ quantity: 1, totalPrice: 10 });
      expect(await alerts()).to.deep.equal(["9001_checkout-changed"]);
    });

    it("lets the person retry when Wallee can't create the payment", async () => {
      await seedVisit();
      wallee.createFails = true;
      await expectRejects(prepare(), "unavailable");
      expect((await checkout()).webAttempts).to.deep.equal({});
      wallee.createFails = false;
      expect(await prepare()).to.deep.equal(page(9001));
    });

    it("hands out no page for a visit closed while Wallee created the payment", async () => {
      await seedVisit();
      wallee.onCreate = () =>
        closeCheckoutAndGetPaymentHandler(
          request({ ...visitInput("co1"), paymentMethod: "rechnung" }) as never,
        );
      await expectRejects(prepare(), "failed-precondition");
      expect(await checkout()).to.not.have.property("webAttempts");
    });

    it("refuses a second preparation next to a running one", async () => {
      await seedVisit();
      wallee.onCreate = async () => {
        wallee.onCreate = null;
        await expectRejects(prepare("co1", 5), "aborted");
      };
      expect(await prepare()).to.deep.equal(page(9001));
      expect(wallee.created).to.have.length(1);
    });

    it("refuses a kiosk session, a stranger, malformed input and a closed visit", async () => {
      await seedVisit();
      const input = visitInput("co1");
      const kiosk = <T>(data: T) => request(data, "tag:x", kioskToken);
      await expectRejects(prepareWebPaymentHandler(kiosk(input)), "permission-denied");
      await expectRejects(prepareBillPaymentHandler(kiosk({ billId: "b1" })), "permission-denied");
      await expectRejects(checkWebPaymentHandler(kiosk({ checkoutId: "co1" })), "permission-denied");
      await expectRejects(prepareWebPaymentHandler(request(input, "someone-else")), "permission-denied");
      await expectRejects(check({ checkoutId: "co1" }, "someone-else"), "permission-denied");
      // Ids a client can give its own checkout, but no reference can carry.
      for (const id of ["a/b", "my-cart_1", "..", "x".repeat(41)]) {
        await expectRejects(check({ checkoutId: id }), "invalid-argument");
        await expectRejects(prepare(id), "invalid-argument");
      }
      await expectRejects(prepareWebPaymentHandler(request({ ...input, persons: [] })), "invalid-argument");
      await seedVisit("closed", { status: "closed", paymentMethod: "rechnung" });
      await expectRejects(prepare("closed"), "failed-precondition", "checkout-closed");
      expect(wallee.created).to.have.length(0);
    });

    it("refuses while the method is off, and while Wallee isn't set up", async () => {
      await seedVisit();
      await seedBill();
      process.env.PAYMENT_METHODS_WEB = "rechnung,monthly,raisenow";
      await expectRejects(prepare(), "failed-precondition");
      await expectRejects(prepareBill(), "failed-precondition");
      process.env.PAYMENT_METHODS_WEB = "wallee_web";
      process.env.WALLEE_SPACE_ID = "";
      await expectRejects(prepare(), "failed-precondition");
      expect(wallee.created).to.have.length(0);
    });

    it("stops after too many attempts", async () => {
      await seedVisit();
      for (let i = 0; i < MAX_WEB_ATTEMPTS; i++) {
        await prepare();
        wallee.move(9001 + i, "FAILED");
      }
      await expectRejects(prepare(), "failed-precondition");
      // Not for good: they stop counting after a week.
      await getFirestore().doc("checkouts/co1").update({
        "webAttempts.1.createdAt": Timestamp.fromMillis(Date.now() - 8 * DAY_MS),
      });
      expect(await prepare()).to.include({ status: "redirect" });
    });

    it("works for a guest, and only in the session that opened the visit", async () => {
      await seedVisit("co1", { userId: null, modifiedBy: "anon-1", firebaseUid: "anon-1" });
      const input = { ...visitInput("co1"), persons: [{ ...wirePersons[0], userId: null }] };
      const as = (uid: string) => prepareWebPaymentHandler(request(input, uid, anonToken));
      await expectRejects(as("anon-2"), "permission-denied");
      expect(await as("anon-1")).to.deep.equal(page(9001));
      wallee.pay(9001);
      const answer = await checkWebPaymentHandler(request({ checkoutId: "co1" }, "anon-1", anonToken));
      expect(answer.status).to.equal("paid");
      expect((await bills())[0].userId).to.equal(null);
      expect(await checkWebPaymentHandler(request({ checkoutId: "co1" }, "anon-1", anonToken))).to.deep.equal(answer);
    });
  });

  describe("what doesn't settle a visit", () => {
    beforeEach(async () => {
      await seedVisit();
      await prepare();
    });
    afterEach(async () => {
      expect((await checkout()).status).to.equal("open");
      expect(await bills()).to.have.length(0);
    });

    it("simulated money in production", async () => {
      for (const authorizationEnvironment of ["TEST", null]) {
        wallee.pay(9001, { authorizationEnvironment });
        expect(await deliver(9001)).to.equal("test-payment");
      }
      expect((await runReconcileTerminalPayments())?.outcomes).to.deep.equal({ "test-payment": 1 });
      expect((await check({ checkoutId: "co1" })).status).to.equal("pending");
      await expectRejects(prepare(), "failed-precondition");
      expect(await alerts()).to.deep.equal(["9001_test-payment"]);
    });

    it("another amount or currency", async () => {
      wallee.pay(9001, { authorizationAmount: 24 });
      expect(await deliver(9001)).to.equal("amount-mismatch");
      wallee.pay(9001, { currency: "EUR" });
      expect(await deliver(9001)).to.equal("amount-mismatch");
      expect(await alerts()).to.deep.equal(["9001_amount-mismatch"]);
    });

    it("a transaction we didn't create, whatever reference it carries", async () => {
      wallee.pay(9001);
      const real = wallee.transactions.get(9001)!;
      wallee.move(9001, "PENDING");
      const reference = (merchantReference: string) =>
        wallee.transactions.set(7777, { ...real, id: 7777, merchantReference });
      reference("P-web-co1-1");
      expect(await deliver(7777)).to.equal("unmatched");
      reference("P-web-co1-9");
      expect(await deliver(7777)).to.equal("unmatched");
      reference("P-web-nosuchvisit-1");
      expect(await deliver(7777)).to.equal("unmatched");
      reference("S-web-co1-1");
      expect(await deliver(7777)).to.equal("other-environment");
      // The terminal's format doesn't let an online payment in.
      reference("P-co1-1");
      expect(await deliver(7777)).to.equal("ignored");
      wallee.move(9001, "PENDING");
    });

    it("an approval that couldn't be booked later", async () => {
      for (const wrong of [
        { authorizationEnvironment: "TEST" },
        { authorizationAmount: 24 },
        { currency: "EUR" },
      ]) {
        wallee.pay(9001, { state: "AUTHORIZED", ...wrong });
        expect(await deliver(9001)).to.equal("ignored");
        expect((await check({ checkoutId: "co1" })).status).to.equal("pending");
        // Nor may the person pay another way on top.
        await expectRejects(
          closeCheckoutAndGetPaymentHandler(
            request({ ...visitInput("co1"), paymentMethod: "rechnung" }) as never,
          ),
          "failed-precondition",
        );
      }
      expect(await alerts()).to.deep.equal([]);
    });
  });

  it("takes simulated money outside production", async () => {
    process.env.WALLEE_REFERENCE_PREFIX = "S";
    await seedVisit();
    await prepare();
    wallee.pay(9001, { authorizationEnvironment: "TEST" });
    expect(await deliver(9001)).to.equal("settled");
  });

  it("alerts once when Wallee takes back a settled payment", async () => {
    await seedVisit();
    await prepare();
    await seedBill();
    await prepareBill();
    for (const id of [9001, 9002]) {
      wallee.pay(id);
      expect(await deliver(id)).to.equal("settled");
      wallee.move(id, "DECLINE");
      expect(await deliver(id)).to.equal("ignored");
      expect(await deliver(id)).to.equal("ignored");
    }
    expect(await alerts()).to.deep.equal(["9001_voided", "9002_voided"]);
  });

  describe("an open bill", () => {
    beforeEach(() => seedBill());

    it("is paid and keeps its method and document, without a mail", async () => {
      const before = await bill();
      expect(await prepareBill()).to.deep.equal(page(9001));
      expect(wallee.created[0]).to.deep.include({
        reference: "P-bill-b1-1",
        amount: 40,
        lineItemName: "RE-4200001",
        returnUrl: "https://checkout.example.ch/account/bills?paid=b1",
      });
      expect(await check({ billId: "b1" })).to.deep.equal({ status: "pending", amount: 40 });

      wallee.pay(9001);
      const [status] = await Promise.all([check({ billId: "b1" }), deliver(9001), deliver(9001)]);
      expect(status).to.deep.equal({ status: "paid", amount: 40 });
      const paid = await bill();
      expect(paid).to.include({
        paidVia: "wallee_web",
        walleeTransactionId: 9001,
        paymentMethod: "rechnung",
        document: "rechnung",
        paymentMethodConfirmationSource: "user",
      });
      expect(paid.paidAt?.toDate().toISOString()).to.equal("2026-12-20T10:00:00.000Z");
      expect(paid.emailSentAt?.isEqual(before.emailSentAt!)).to.equal(true);
      // The update trigger sees no commit: no PDF, no mail, no membership.
      await handleBillUpdated("b1", before, paid);
      expect((await bill()).storagePath).to.equal(null);
      expect(await deliver(9001)).to.equal("already-settled");
      expect(await prepareBill()).to.deep.equal({ status: "paid" });
      expect(await alerts()).to.deep.equal([]);
    });

    it("isn't a RaiseNow bill until that is an invoice after the last import", async () => {
      await seedBill("b1", { paymentMethod: "raisenow", document: "beleg" });
      await expectRejects(prepareBill(), "failed-precondition", "twint-not-reconciled");
      expect(wallee.created).to.have.length(0);
      await getFirestore().doc("bills/b1").update({ paymentMethod: "rechnung" });
      await prepareBill();
      wallee.pay(9001);
      expect(await deliver(9001)).to.equal("settled");
      expect(await bill()).to.include({ paymentMethod: "rechnung", document: "beleg" });
    });

    it("approved, stays open until the money is there; a lost approval is reported", async () => {
      await seedBill();
      await prepareBill();
      wallee.pay(9001, { state: "AUTHORIZED" });
      await deliver(9001);
      expect(await check({ billId: "b1" })).to.deep.equal({ status: "approved", amount: 40 });
      expect((await bill()).paidAt).to.equal(null);
      wallee.move(9001, "VOIDED");
      await deliver(9001);
      expect((await bill()).paidAt).to.equal(null);
      expect(await alerts()).to.deep.equal(["9001_approval-lost"]);
    });

    it("continues the same page and starts anew after a failure", async () => {
      await prepareBill();
      expect(await prepareBill()).to.deep.equal(page(9001));
      wallee.move(9001, "FAILED");
      expect(await check({ billId: "b1" })).to.deep.equal({ status: "failed", amount: 40 });
      expect(await prepareBill()).to.deep.equal(page(9002));
      expect(parseWebPaymentReference(wallee.created[1].reference)?.attempt).to.equal(2);
    });

    it("refuses what isn't the person's or isn't payable online", async () => {
      await expectRejects(prepareBill("b1", "someone-else"), "permission-denied");
      await expectRejects(check({ billId: "b1" }, "someone-else"), "permission-denied");
      await expectRejects(prepareBill("nosuchbill"), "not-found");

      const refused = async (extra: Record<string, unknown>, reason: string) => {
        await seedBill("b2", extra);
        await expectRejects(prepareBill("b2"), "failed-precondition", reason);
      };
      await refused({ created: Timestamp.now() }, "not-reconciled");
      await refused({ cancelledAt: Timestamp.now() }, "not-due");
      await refused({ paymentMethod: "monthly", document: "beleg", kind: "beleg" }, "not-due");
      // From before ADR-0052: only the legacy marker says so.
      await seedBill("b2", { kind: "beleg" });
      await getFirestore()
        .doc("bills/b2")
        .update({ paymentMethod: FieldValue.delete(), document: FieldValue.delete() });
      await expectRejects(prepareBill("b2"), "failed-precondition", "not-due");
      await refused({ amount: 0 }, "not-due");
      await seedBill("b2", { userId: null });
      await expectRejects(prepareBill("b2"), "permission-denied");

      await getFirestore().doc("config/paymentImport").delete();
      await expectRejects(prepareBill("b1"), "failed-precondition", "not-reconciled");
      expect(wallee.created).to.have.length(0);
    });

    it("stays as it is when it was paid by bank or cancelled meanwhile", async () => {
      await prepareBill();
      await adminMarkBillsPaidHandler(
        request({ bills: [{ billId: "b1", paidVia: "ebanking" }] }, "admin", { admin: true }),
      );
      await seedBill("b2");
      await prepareBill("b2");
      await getFirestore().doc("bills/b2").update({ cancelledAt: Timestamp.now() });
      wallee.pay(9001);
      wallee.pay(9002);
      expect(await deliver(9001)).to.equal("double-charge");
      expect(await deliver(9002)).to.equal("double-charge");
      expect((await bill()).paidVia).to.equal("ebanking");
      expect((await bill("b2")).paidAt).to.equal(null);
      expect(await alerts()).to.deep.equal(["9001_double-charge", "9002_double-charge"]);
    });

    it("needs the right amount, currency and transaction", async () => {
      await prepareBill();
      wallee.pay(9001, { authorizationAmount: 4 });
      expect(await deliver(9001)).to.equal("amount-mismatch");
      wallee.pay(9001, { authorizationEnvironment: "TEST" });
      expect(await deliver(9001)).to.equal("test-payment");
      wallee.pay(9001);
      wallee.transactions.set(7777, { ...wallee.transactions.get(9001)!, id: 7777 });
      expect(await deliver(7777)).to.equal("unmatched");
      expect((await bill()).paidAt).to.equal(null);
    });

    it("can't be marked paid online by an admin", async () => {
      await expectRejects(
        adminMarkBillsPaidHandler(
          request({ bills: [{ billId: "b1", paidVia: "wallee_web" }] }, "admin", { admin: true }),
        ),
        "invalid-argument",
      );
    });
  });

  describe("closing and cancelling around an online payment", () => {
    const close = (paymentMethod: string) =>
      closeCheckoutAndGetPaymentHandler(request({ ...visitInput("co1"), paymentMethod }) as never);
    const cancel = () => cancelVisitHandler(request({ checkoutId: "co1" }));

    it("doesn't take the client's word for it", async () => {
      await seedVisit();
      await expectRejects(close("wallee_web"), "invalid-argument");
    });

    it("lets an unfinished payment go when the person picks the invoice", async () => {
      await seedVisit();
      await prepare();
      expect((await close("rechnung")).paymentMethod).to.equal("rechnung");
      expect(await checkout()).to.not.have.property("webAttempts");
      wallee.pay(9001);
      expect(await deliver(9001)).to.equal("double-charge");
    });

    it("books a payment already made instead of the invoice", async () => {
      await seedVisit();
      await prepare();
      wallee.pay(9001, { state: "AUTHORIZED" });
      await expectRejects(close("rechnung"), "failed-precondition");
      wallee.pay(9001);
      expect((await close("rechnung")).paymentMethod).to.equal("wallee_web");
      const all = await bills();
      expect(all).to.have.length(1);
      expect(all[0].paidVia).to.equal("wallee_web");
    });

    it("while Wallee is unreachable, takes the invoice only for a page opened long ago", async () => {
      await seedVisit();
      await prepare();
      wallee.transactions.clear();
      await expectRejects(close("rechnung"), "failed-precondition");
      expect((await checkout()).status).to.equal("open");
      await openedLongAgo();
      expect((await close("rechnung")).paymentMethod).to.equal("rechnung");
    });

    it("cancels an empty visit only once no online payment can arrive", async () => {
      await seedVisit();
      await itemsCol("co1").doc("i0").delete();
      await prepare();
      await expectRejects(cancel(), "failed-precondition", "online-payment-pending");
      wallee.move(9001, "FAILED");
      await cancel();
      expect((await checkout()).status).to.equal("cancelled");

      await seedVisit("co1");
      await itemsCol("co1").doc("i0").delete();
      await prepare();
      wallee.pay(9002, { state: "AUTHORIZED" });
      await expectRejects(cancel(), "failed-precondition", "not-open");
      expect((await checkout()).status).to.equal("awaiting_payment");

      await seedVisit("co1");
      await itemsCol("co1").doc("i0").delete();
      await prepare();
      wallee.move(9003, "FAILED");
      await cancel();
      expect((await checkout()).status).to.equal("cancelled");
      expect(await checkout()).to.not.have.property("webAttempts");

      await seedVisit();
      await itemsCol("co1").doc("i0").delete();
      await prepare();
      wallee.pay(9004);
      await expectRejects(cancel(), "failed-precondition", "not-open");
      expect((await checkout()).status).to.equal("closed");
    });

    it("blocks the erasure of a person only the attempt still names", async () => {
      await seedVisit();
      await prepare();
      await getFirestore().doc("checkouts/co1").update({ persons: [] });
      const blockers = await findBlockers(getFirestore(), {
        email: "alice@example.com",
      } as never);
      expect(blockers.map((b) => b.type)).to.deep.equal(["person-in-open-checkout"]);
    });
  });

  describe("the kiosk's terminal after an online payment", () => {
    beforeEach(() => {
      process.env.WALLEE_TERMINAL_ID = "300";
      process.env.PAYMENT_METHODS_KIOSK = "wallee_terminal,rechnung";
    });
    const tap = () => prepareTerminalPaymentHandler(request(visitInput("co1")) as never);

    it("doesn't charge again what was paid online", async () => {
      await seedVisit();
      await prepare();
      wallee.pay(9001, { state: "AUTHORIZED" });
      await expectRejects(tap(), "failed-precondition", "checkout-closed");
      expect((await checkout()).status).to.equal("awaiting_payment");
      wallee.pay(9001);
      await expectRejects(tap(), "failed-precondition", "checkout-closed");
      expect((await checkout()).paymentMethod).to.equal("wallee_web");
      expect(await checkout()).to.not.have.property("terminalAttemptCount");
    });

    it("takes the visit when the online payment was left unfinished", async () => {
      await seedVisit();
      await prepare();
      expect((await tap()).reference).to.equal("P-co1-1");
      // Nor does Wallee being unreachable, unless they may just have paid.
      wallee.transactions.clear();
      await expectRejects(tap(), "failed-precondition");
      await openedLongAgo();
      expect((await tap()).reference).to.equal("P-co1-2");
    });
  });

  describe("the nightly reconcile", () => {
    it("settles online payments when the terminal's search fails, and still fails", async () => {
      process.env.WALLEE_TERMINAL_ID = "300";
      await seedVisit();
      await prepare();
      wallee.pay(9001);
      const run = await runReconcileTerminalPayments().then(
        () => "done",
        () => "failed",
      );
      expect(run).to.equal("failed");
      expect((await checkout()).status).to.equal("closed");
    });

    it("settles visits and bills whose webhook was lost, without a terminal", async () => {
      await seedVisit();
      await seedBill();
      await prepare();
      await prepareBill();
      wallee.pay(9001);
      wallee.pay(9002);
      const report = await runReconcileTerminalPayments();
      expect(report).to.deep.include({ checked: 2, outcomes: { settled: 2 }, fromStoredAttempts: 0 });
      expect((await runReconcileTerminalPayments())?.outcomes).to.deep.equal({ "already-settled": 2 });
    });

    it("finds an approved visit by its stored id", async () => {
      await seedVisit();
      await prepare();
      wallee.pay(9001, { state: "AUTHORIZED" });
      await deliver(9001);
      wallee.pay(9001);
      wallee.searchFinds = false;
      expect((await runReconcileTerminalPayments())?.fromStoredAttempts).to.equal(1);
      expect((await checkout()).status).to.equal("closed");
    });

    it("finds them by their stored ids when Wallee's search doesn't", async () => {
      await seedVisit();
      await seedBill();
      await seedVisit("co2");
      await prepare();
      await prepareBill();
      await prepare("co2");
      wallee.pay(9001);
      wallee.pay(9002);
      // One Wallee doesn't know any more must not stop the others.
      wallee.transactions.delete(9003);
      const search = sinon.stub(wallee, "searchPaidWebTransactions").rejects(new Error("bad query"));
      expect((await runReconcileTerminalPayments())?.fromStoredAttempts).to.equal(2);
      search.restore();
      expect((await checkout()).status).to.equal("closed");
      expect((await bill()).paidVia).to.equal("wallee_web");
    });
  });

  it("walks a payment through the emulator's fake Wallee", async () => {
    setWalleeApiForTest(null);
    await seedVisit();
    const answer = await prepare();
    const id = (await checkout()).webAttempts!["1"].transactionId!;
    expect(answer).to.deep.equal({
      status: "redirect",
      paymentUrl: `https://wallee.invalid/payment/${id}`,
    });
    const doc = getFirestore().doc(`testing_wallee/${id}`);
    expect((await doc.get()).get("returnUrl")).to.contain("/checkout?payment=return");
    expect((await check({ checkoutId: "co1" })).status).to.equal("pending");
    await doc.update({ state: "FAILED" });
    expect((await check({ checkoutId: "co1" })).status).to.equal("failed");
    await doc.update({ state: "FULFILL" });
    expect((await (await walleeApi()).searchPaidWebTransactions(new Date(0))).map((t) => t.id)).to.deep.equal([id]);
    expect((await check({ checkoutId: "co1" })).status).to.equal("paid");
  });
});
