// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The operations on visits and bills (ADR-0057), run as a preview and applied. */

import { expect } from "chai";
import * as sinon from "sinon";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { clearFirestore, setupEmulator, teardownEmulator } from "../emulator-helper";
import * as billTriggers from "../../src/invoice/bill_triggers";
import { OPERATIONS } from "../../src/mcp/change/operations";
import { shapeOf } from "../../src/mcp/change/schema";
import { runBatch, type BatchResult, type PlannedOperation } from "../../src/mcp/change/run";
import type { Phrase } from "../../src/mcp/change/phrase";

type Args = Record<string, any>;
const DAY = 86_400_000;
const YEAR = 365 * DAY;
const CREATED = Timestamp.fromDate(new Date("2026-08-12T10:00:00Z"));

describe("MCP changes of visits and bills (integration)", function () {
  this.timeout(30000);
  let db: Firestore;
  let mail: sinon.SinonStub;
  let notice: sinon.SinonStub;

  before(async () => {
    await setupEmulator();
    db = getFirestore();
  });
  after(() => teardownEmulator());
  afterEach(() => sinon.restore());

  const line = (totalPrice: number, more: Args = {}) => ({
    workshop: "holz",
    description: "Sperrholz",
    origin: "manual",
    type: "material",
    catalogId: null,
    pricingModel: "count",
    created: CREATED,
    quantity: 1,
    unitPrice: totalPrice,
    totalPrice,
    ...more,
  });

  async function visit(id: string, items: Args[], more: Args = {}) {
    const materialCost = items.reduce((sum, item) => sum + item.totalPrice, 0);
    await db.doc(`checkouts/${id}`).set({
      userId: db.doc("users/erika"),
      status: "closed",
      usageType: "regular",
      created: CREATED,
      closedAt: CREATED,
      workshopsVisited: ["holz"],
      persons: [
        {
          name: "Erika Muster",
          email: "erika@example.com",
          userType: "erwachsen",
          usageType: "regular",
          userRef: db.doc("users/erika"),
        },
      ],
      modifiedBy: "erika",
      modifiedAt: CREATED,
      firebaseUid: null,
      billRef: null,
      summary: {
        totalPrice: 15 + materialCost,
        entryFees: 15,
        machineCost: 0,
        materialCost,
        tip: 0,
        discountAmount: 0,
      },
      paymentMethod: "rechnung",
      ...more,
    });
    for (const [i, item] of items.entries()) {
      await db.doc(`checkouts/${id}/items/${id}-${i}`).set(item);
    }
  }

  const bill = (id: string, checkouts: string[], more: Args = {}) =>
    db.doc(`bills/${id}`).set({
      userId: db.doc("users/erika"),
      checkouts: checkouts.map((c) => db.doc(`checkouts/${c}`)),
      referenceNumber: 42000010,
      amount: 25,
      currency: "CHF",
      storagePath: `invoices/${id}.pdf`,
      created: CREATED,
      paidAt: null,
      paidVia: null,
      pdfGeneratedAt: CREATED,
      emailSentAt: CREATED,
      paymentMethodConfirmationTime: CREATED,
      paymentMethodConfirmationSource: "user",
      paymentMethod: "rechnung",
      document: "rechnung",
      kind: "invoice",
      aggregatedIntoBillRef: null,
      source: "checkout",
      cancelledAt: null,
      ...more,
    });

  beforeEach(async () => {
    await clearFirestore();
    sinon.stub(billTriggers, "tryGeneratePdf").resolves(true);
    mail = sinon.stub(billTriggers, "trySendEmail").resolves(true);
    notice = sinon.stub(billTriggers, "trySendCancellationNotice").resolves(true);
    await db.doc("config/pricing").set({
      workshops: { holz: { label: "Holzwerkstatt", order: 1 } },
      entryFees: {
        erwachsen: { regular: 15, materialbezug: 0 },
        kind: { regular: 7.5, materialbezug: 0 },
        firma: { regular: 30, materialbezug: 0 },
      },
    });
    await db
      .doc("config/billing")
      .set({ nextBillNumber: 100, referenceNumberFormat: "shifted-v1" });
    await db.doc("config/catalog-references").set({ badge: db.doc("catalog/badge") });
    for (const uid of ["erika", "otto"]) {
      await db.doc(`users/${uid}`).set({
        created: CREATED,
        firstName: uid,
        lastName: "Muster",
        email: `${uid}@example.com`,
        permissions: {},
        roles: [],
      });
    }
    const variant = (id: string, pricingModel: string, amount: number, member?: number) => ({
      id,
      pricingModel,
      unitPrice: { default: amount, ...(member ? { member } : {}) },
    });
    for (const [id, name, variants] of [
      ["screws", "Schrauben", [variant("default", "count", 2, 1)]],
      ["birch", "Birke", [variant("default", "area", 40)]],
      ["badge", "Badge", [variant("default", "count", 5)]],
    ] as const) {
      await db.doc(`catalog/${id}`).set({
        code: `10${name.length}`,
        name,
        labelName: name,
        labelMass: "",
        workshops: ["holz"],
        category: ["Platten"],
        variants,
        active: true,
        userCanAdd: true,
        description: null,
      });
    }
  });

  /** Paths stand in for the handles that `propose_changes` opens. */
  const opened = (value: any): unknown => {
    if (Array.isArray(value)) return value.map(opened);
    if (!value || typeof value !== "object") return value;
    if (typeof value.handle === "string") return { $ref: value.handle };
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, opened(v)]));
  };

  async function run(operations: Args[], apply = false): Promise<BatchResult> {
    const planned = operations.map(({ op, as, ...input }): PlannedOperation => ({
      op,
      as,
      shape: shapeOf(OPERATIONS[op]),
      input: opened(OPERATIONS[op].input.parse(input)) as Record<string, unknown>,
    }));
    const result = await db.runTransaction(async (tx) => {
      const batch = await runBatch(
        tx,
        planned,
        operations.map((_, i) => `new${i}`),
        "admin1"
      );
      if (apply) {
        expect(batch.applicable, texts(batch).join("\n")).to.equal(true);
        batch.commit();
      }
      return batch;
    });
    if (apply) for (const { steps } of result.items) for (const step of steps) await step();
    return result;
  }
  const text = (phrase: Phrase) =>
    phrase.map((p: any) => (typeof p === "string" ? p : (p.id ?? p.text ?? ""))).join("");
  const texts = ({ items, problems }: BatchResult) =>
    [
      ...items.flatMap((item) => [...item.effects, ...(item.problem ? [item.problem] : [])]),
      ...problems,
    ].map(text);
  const read = async (path: string): Promise<Args> => (await db.doc(path).get()).data() as Args;
  const items = async (id: string) =>
    (await db.collection(`checkouts/${id}/items`).get()).docs.map((d) => d.data());

  /** What the page showed is what happens. */
  async function previewThenApply(operation: Args): Promise<string[]> {
    const preview = await run([operation]);
    const applied = await run([operation], true);
    expect(applied.fingerprint).to.equal(preview.fingerprint);
    return texts(preview);
  }
  async function refused(operation: Args, message: string) {
    const result = await run([operation]);
    expect(result.applicable, message).to.equal(false);
    expect(texts(result).join()).to.contain(message);
  }

  describe("bills", () => {
    const pay = { op: "set_bill_payment", bill: "bills/b1", paid: true, paidVia: "ebanking" };

    it("books a payment and takes it back", async () => {
      await bill("b1", ["v1"]);
      await previewThenApply({ ...pay, paidAt: "2026-08-20" });
      const paid = await read("bills/b1");
      expect(paid.paidVia).to.equal("ebanking");
      expect(paid.paidAt.toDate().toISOString()).to.equal("2026-08-20T10:00:00.000Z");
      await run([{ op: "set_bill_payment", bill: "bills/b1", paid: false }], true);
      expect(await read("bills/b1")).to.include({ paidAt: null, paidVia: null });
      expect(mail.called).to.equal(false);
    });

    it("refuses a payment that can't be right", async () => {
      await bill("b1", ["v1"]);
      await refused({ ...pay, paidAt: "2026-08-01" }, "vor der Rechnung");
      await refused({ ...pay, paidAt: "2999-01-01" }, "in der Zukunft");
      await refused({ ...pay, paidVia: undefined }, "paidVia");
      await bill("b1", ["v1"], { cancelledAt: CREATED });
      await refused(pay, "storniert");
      await bill("b1", ["v1"], { paidAt: CREATED, paidVia: "wallee_web" });
      await refused({ op: "set_bill_payment", bill: "bills/b1", paid: false }, "von Hand");
      await bill("b1", ["v1"], { paymentMethod: "monthly", document: "beleg", kind: "beleg" });
      await refused(pay, "Sammelrechnung");
      await bill("b1", ["v1"], {
        webAttempts: { 1: { createdAt: Timestamp.now(), transactionId: 7, amount: 25 } },
      });
      await refused(pay, "gerade online bezahlt");
    });

    it("sends the mail only after the change is stored", async () => {
      await visit("v1", [line(10)]);
      await bill("b1", ["v1"]);
      const said = await previewThenApply({ op: "send_bill", bill: "bills/b1" });
      expect(said).to.deep.equal(["erika bekommt eine Mail mit b1, wie schon am 12.08.2026."]);
      expect(mail.callCount).to.equal(1);
      expect((await read("bills/b1")).emailSentAt).to.equal(null);
    });

    it("remembers the mail before if this one fails", async () => {
      await visit("v1", [line(10)]);
      await bill("b1", ["v1"]);
      mail.resolves(false);
      await run([{ op: "send_bill", bill: "bills/b1" }], true);
      expect((await read("bills/b1")).emailSentAt.isEqual(CREATED)).to.equal(true);
    });

    it("refuses to send where there is nothing or nobody", async () => {
      await visit("v1", [line(10)]);
      await bill("b1", ["v1"], { cancelledAt: CREATED });
      await refused({ op: "send_bill", bill: "bills/b1" }, "storniert");
      await bill("b1", ["v1"]);
      await db.doc("users/erika").update({ email: null });
      await refused({ op: "send_bill", bill: "bills/b1" }, "keine Adresse");
    });

    it("ends a renewal and takes its year back", async () => {
      await visit("v1", [line(80)]);
      await bill("b1", ["v1"], { source: "membership-renewal", amount: 80 });
      const until = Timestamp.fromMillis(Date.now() + YEAR + 5 * DAY);
      await db.doc("memberships/m1").set({
        type: "single",
        status: "active",
        ownerUserId: db.doc("users/erika"),
        members: [db.doc("users/erika")],
        created: CREATED,
        validUntil: until,
        autoRenew: true,
        paymentCheckouts: [db.doc("checkouts/v0"), db.doc("checkouts/v1")],
      });
      const said = await previewThenApply({
        op: "cancel_renewal",
        bill: "bills/b1",
        reason: "left",
      });
      expect(said.join()).to.contain("verlängert sich nicht mehr").and.contain("«Austritt»");
      const membership = await read("memberships/m1");
      expect(membership.autoRenew).to.equal(false);
      expect(until.toMillis() - membership.validUntil.toMillis()).to.equal(YEAR);
      expect(membership.paymentCheckouts.map((r: any) => r.id)).to.deep.equal(["v0"]);
      expect(await read("bills/b1")).to.include({ cancellationReason: "Austritt" });
      expect(await read("checkouts/v1")).to.include({ status: "cancelled", statsFlushedAt: null });
      expect(notice.calledOnceWith("b1")).to.equal(true);
      await refused({ op: "cancel_renewal", bill: "bills/b1", reason: "left" }, "schon storniert");
    });
  });

  describe("open visits", () => {
    const open = { status: "open", closedAt: null, summary: null, paymentMethod: null };

    it("changes, removes and adds lines at today's price", async () => {
      await visit(
        "v1",
        [
          line(10, { quantity: 5, unitPrice: 2 }),
          line(7),
          line(20, { pricingModel: "area", quantity: 0.5, unitPrice: 40 }),
        ],
        open
      );
      const said = await previewThenApply({
        op: "set_visit",
        visit: "checkouts/v1",
        lines: [
          { line: "checkouts/v1/items/v1-0", quantity: 3 },
          { line: "checkouts/v1/items/v1-1", remove: true },
          { line: "checkouts/v1/items/v1-2", sizeCm: { length: 100, width: 100 } },
        ],
        addLines: [{ item: "catalog/screws", quantity: 4 }],
      });
      expect(said).to.include("v1-0: 5 Stk, CHF 10.00 → 3 Stk, CHF 6.00.");
      expect(said).to.include("screws kommt dazu (4 Stk, CHF 8.00).");
      const now = (await items("v1")).map(({ quantity, totalPrice }) => [quantity, totalPrice]);
      expect(now).to.have.deep.members([
        [3, 6],
        [1, 40],
        [4, 8],
      ]);
    });

    it("gives a member the price for members", async () => {
      await visit("v1", [], open);
      const membership = db.doc("memberships/m1");
      await membership.set({
        type: "single",
        status: "active",
        ownerUserId: db.doc("users/erika"),
        members: [db.doc("users/erika")],
        created: CREATED,
        validUntil: Timestamp.fromMillis(Date.now() + DAY),
        autoRenew: false,
        paymentCheckouts: [],
      });
      await db.doc("users/erika").update({ activeMembership: membership });
      const addLines = [{ item: "catalog/screws", quantity: 4 }];
      await run([{ op: "set_visit", visit: "checkouts/v1", addLines }], true);
      expect((await items("v1"))[0].totalPrice).to.equal(4);
    });

    it("refuses what doesn't fit the line or the article", async () => {
      await visit("v1", [line(10), line(5, { pricingModel: "sla" })], open);
      await visit("v2", [line(10)], open);
      const change = (more: Args) => ({ op: "set_visit", visit: "checkouts/v1", ...more });
      const at = "checkouts/v1/items/v1-0";
      await refused(change({}), "Es fehlt");
      await refused(change({ lines: [{ line: at, quantity: 1.5 }] }), "ganzen Stücken");
      await refused(change({ lines: [{ line: at, totalPrice: 5 }] }), "braucht eine Menge");
      await refused(
        change({ lines: [{ line: "checkouts/v1/items/v1-1", totalPrice: 1 }] }),
        "nur die Person selbst"
      );
      await refused(
        change({ lines: [{ line: "checkouts/v2/items/v2-0", quantity: 1 }] }),
        "gehört nicht zu"
      );
      await refused(
        change({ addLines: [{ item: "catalog/badge", quantity: 1 }] }),
        "hier nicht verkaufen"
      );
      const tiny = { length: 0.05, width: 0.05 };
      await refused(change({ addLines: [{ item: "catalog/birch", sizeCm: tiny }] }), "zu wenig");
      await db.doc("catalog/screws").update({ active: false });
      await refused(
        change({ addLines: [{ item: "catalog/screws", quantity: 1 }] }),
        "ausgeschaltet"
      );
      await refused(change({ addLines: [{ item: "catalog/birch", quantity: 1 }] }), "sizeCm");
      await db.doc("config/catalog-references").update({ membership: db.doc("catalog/birch") });
      await db.doc(at).update({ catalogId: db.doc("catalog/birch") });
      await refused(change({ lines: [{ line: at, quantity: 3 }] }), "nur entfernen");
    });

    it("cancels one, but not while somebody pays", async () => {
      await visit("v1", [line(10)], open);
      const cancel = { op: "set_visit", visit: "checkouts/v1", cancel: true };
      await db.doc("checkouts/v1").update({
        webAttempts: {
          1: { createdAt: Timestamp.fromMillis(Date.now() - 2 * DAY), transactionId: 9 },
        },
      });
      await refused(cancel, "eine Woche");
      await visit("v1", [line(10)], { ...open, status: "awaiting_payment" });
      await refused(cancel, "wird gerade bestätigt");
      await visit("v1", [line(10)], open);
      await previewThenApply(cancel);
      const cancelled = await read("checkouts/v1");
      expect(cancelled.status).to.equal("cancelled");
      expect(cancelled).to.not.have.property("statsFlushedAt");
      await refused(cancel, "nicht mehr offen");
    });
  });

  describe("visits with a bill", () => {
    const correct = (more: Args, visitId = "v1") => ({
      op: "correct_visit",
      reason: "wrong_quantity",
      visits: [{ visit: `checkouts/${visitId}`, ...more }],
    });
    beforeEach(async () => {
      await visit("v1", [line(10, { quantity: 5, unitPrice: 2 })], { billRef: db.doc("bills/b1") });
      await bill("b1", ["v1"]);
    });

    it("replaces the bill with a corrected one", async () => {
      const said = await previewThenApply(
        correct({ lines: [{ line: "checkouts/v1/items/v1-0", quantity: 3 }] })
      );
      expect(said).to.include("v1-0: 5 Stk, CHF 10.00 → 3 Stk, CHF 6.00.");
      expect(said.join()).to.match(/b1 über CHF 25\.00 wird ersetzt durch \S+ über CHF 21\.00/);
      const old = await read("bills/b1");
      expect(old).to.include({ cancellationReason: "Falsche Menge", cancelledBy: "admin1" });
      const next = (await old.supersededByBillRef.get()).data();
      expect(next).to.include({ amount: 21, referenceNumber: 42000011 });
      expect((await next.checkouts[0].get()).get("status")).to.equal("closed");
      expect(mail.calledOnceWith(old.supersededByBillRef.id)).to.equal(true);
    });

    it("changes who came, and what they pay for it", async () => {
      const said = await previewThenApply(
        correct({ persons: [{ person: 0, usageType: "materialbezug" }] })
      );
      expect(said).to.include("Rabatt: CHF 0.00 → CHF 15.00.");
      const old = await read("bills/b1");
      expect((await old.supersededByBillRef.get()).get("amount")).to.equal(10);
    });

    it("says what changes about persons and tip", async () => {
      const said = await previewThenApply(
        correct({ persons: [{ person: 0, userType: "firma" }], tip: 5 })
      );
      expect(said).to.include.members([
        "erika: Erwachsen → Firma.",
        "Nutzungsgebühren: CHF 15.00 → CHF 30.00.",
        "Trinkgeld: CHF 0.00 → CHF 5.00.",
      ]);
      expect(
        (await run([correct({ persons: [{ person: 0, feeWaived: true }] })])).applicable
      ).to.equal(false);
    });

    it("cancels without a replacement", async () => {
      const said = await previewThenApply(correct({ cancel: true }));
      expect(said).to.include("b1 über CHF 25.00 wird storniert.");
      expect((await read("bills/b1")).supersededByBillRef ?? null).to.equal(null);
      expect(await read("checkouts/v1")).to.include({ status: "cancelled" });
      expect(notice.calledOnceWith("b1")).to.equal(true);
      expect(mail.called).to.equal(false);
    });

    it("replaces the Sammelrechnung once, for all visits on it", async () => {
      const collected = {
        paymentMethod: "monthly",
        document: "beleg",
        kind: "beleg",
        paymentMethodConfirmationTime: CREATED,
        aggregatedIntoBillRef: db.doc("bills/all"),
      };
      for (const [id, n] of [
        ["a", 61000],
        ["b", 62000],
        ["c", 63000],
      ] as const) {
        await visit(`v${id}`, [line(10)], {
          billRef: db.doc(`bills/b${id}`),
          paymentMethod: "monthly",
        });
        await bill(`b${id}`, [`v${id}`], { ...collected, referenceNumber: n });
      }
      await bill("all", ["va", "vb", "vc"], {
        referenceNumber: 50000,
        amount: 75,
        paymentMethod: "monthly",
        document: "sammelrechnung",
      });
      const said = await previewThenApply({
        op: "correct_visit",
        reason: "recorded_twice",
        visits: [
          { visit: "checkouts/va", cancel: true },
          {
            visit: "checkouts/vb",
            lines: [{ line: "checkouts/vb/items/vb-0", quantity: 2 }],
          },
        ],
      });
      expect(said.filter((s) => s.startsWith("all "))).to.have.length(1);
      expect(said.filter((s) => s.includes("Mail"))).to.have.length(1);
      const next = await (await read("bills/all")).supersededByBillRef.get();
      expect(next.data()).to.include({ amount: 60, referenceNumber: 50001 });
      expect(next.get("checkouts")).to.have.length(2);
      expect((await read("bills/bc")).aggregatedIntoBillRef.id).to.equal(next.id);
      expect(mail.calledOnceWith(next.id)).to.equal(true);
      expect(notice.called).to.equal(false);
    });

    const onSammelrechnung = async (ids: string[]) => {
      for (const [i, id] of ids.entries()) {
        await visit(`v${id}`, [line(10)], {
          billRef: db.doc(`bills/b${id}`),
          paymentMethod: "monthly",
        });
        await bill(`b${id}`, [`v${id}`], {
          referenceNumber: 61000 + i * 1000,
          paymentMethod: "monthly",
          document: "beleg",
          kind: "beleg",
          aggregatedIntoBillRef: db.doc("bills/all"),
        });
      }
      await bill(
        "all",
        ids.map((id) => `v${id}`),
        { referenceNumber: 50000, amount: 25 * ids.length, document: "sammelrechnung" }
      );
    };

    it("replaces a Sammelrechnung only once per change", async () => {
      await onSammelrechnung(["a", "b"]);
      const both = await run([correct({ cancel: true }, "va"), correct({ tip: 5 }, "vb")]);
      expect(both.applicable).to.equal(false);
      expect(texts(both).join()).to.contain("in dieselbe Operation");
    });

    it("charges a fee again only if that day's isn't paid elsewhere", async () => {
      await visit("v0", [], { closedAt: Timestamp.fromMillis(CREATED.toMillis() - 3_600_000) });
      const waived = { ...(await read("checkouts/v1")).persons[0], entryFeeWaivedToday: true };
      await db.doc("checkouts/v1").update({ persons: [waived], "summary.entryFees": 0 });
      const charge = correct({ persons: [{ person: 0, feeWaived: false }] });
      await refused(charge, "an diesem Tag schon");
      await db.doc("checkouts/v0").delete();
      expect(await previewThenApply(charge)).to.include("erika: mit Nutzungsgebühr.");
    });

    it("says who gets the mail as it is after the correction", async () => {
      const guest = (name: string, email: string | null) => ({
        name,
        email,
        userType: "erwachsen",
        usageType: "regular",
      });
      await db.doc("checkouts/v1").update({
        userId: null,
        persons: [guest("A", "a@example.com"), guest("B", null)],
      });
      const said = await previewThenApply(correct({ persons: [{ person: 0, remove: true }] }));
      expect(said.join()).to.contain("keine Adresse").and.not.contain("Der Gast bekommt");
    });

    it("can correct a visit again, by size where the article is", async () => {
      await visit(
        "v1",
        [
          line(20, {
            pricingModel: "area",
            quantity: 0.5,
            unitPrice: 40,
            catalogId: db.doc("catalog/birch"),
            variantId: "default",
          }),
        ],
        { billRef: db.doc("bills/b1") }
      );
      const size = (n: number) => ({ sizeCm: { length: 100, width: n } });
      await run([correct({ lines: [{ line: "checkouts/v1/items/v1-0", ...size(100) }] })], true);
      const { supersededByCheckoutRef: next } = await read("checkouts/v1");
      const [item] = (await next.collection("items").get()).docs;
      const said = await previewThenApply(
        correct({ lines: [{ line: item.ref.path, ...size(200) }] }, next.id)
      );
      expect(said).to.include(`${item.id}: 1 m², CHF 40.00 → 2 m², CHF 80.00.`);
    });

    it("refuses a correction that changes nothing", async () => {
      await refused(
        correct({ lines: [{ line: "checkouts/v1/items/v1-0", quantity: 5 }], tip: 0 }),
        "ist schon so"
      );
      await refused(correct({ persons: [{ person: 0, feeWaived: false }] }), "ist schon so");
    });

    it("prices for whoever was a member on the day of the visit", async () => {
      await db.doc("memberships/m1").set({
        type: "single",
        status: "expired",
        ownerUserId: db.doc("users/erika"),
        members: [db.doc("users/erika")],
        created: Timestamp.fromMillis(CREATED.toMillis() - DAY),
        validUntil: Timestamp.fromMillis(CREATED.toMillis() + DAY),
        autoRenew: false,
        paymentCheckouts: [],
      });
      const said = await run([correct({ addLines: [{ item: "catalog/screws", quantity: 4 }] })]);
      expect(texts(said)).to.include("screws kommt dazu (4 Stk, CHF 4.00).");
      await db.doc("memberships/m1").update({ status: "cancelled" });
      const cancelled = await run([
        correct({ addLines: [{ item: "catalog/screws", quantity: 4 }] }),
      ]);
      expect(texts(cancelled)).to.include("screws kommt dazu (4 Stk, CHF 8.00).");
    });

    it("doesn't send a bill and cancel it in one change", async () => {
      const both = await run([{ op: "send_bill", bill: "bills/b1" }, correct({ cancel: true })]);
      expect(both.applicable).to.equal(false);
      expect(texts(both).join()).to.contain("Beides zusammen geht nicht");
    });

    it("refuses what the admin app refuses, without a name", async () => {
      await db.doc("bills/b1").update({ paidAt: CREATED, paidVia: "ebanking" });
      await refused(correct({ cancel: true }), "bereits bezahlt");
      await db.doc("bills/b1").update({ paidAt: null, paidVia: null });
      await refused(correct({}), "Es fehlt");
      await refused(correct({ persons: [{ person: 3, remove: true }] }), "Die 4. Person");
      await refused(correct({ persons: [{ person: 0, remove: true }] }), "Mindestens eine");
      await refused(correct({ cancel: true, tip: 5 }), "nur allein");
      await db.doc("checkouts/v1").update({ status: "open" });
      await refused(correct({ cancel: true }), "noch offen");
      const result = texts(await run([correct({ cancel: true })]));
      expect(result.join()).to.not.contain("Muster");
    });
  });
});
