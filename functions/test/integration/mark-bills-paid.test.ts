// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Integration coverage for the `adminMarkBillsPaid` callable
 * (functions/src/invoice/mark_bills_paid.ts) — the single write path for
 * booking payments from the admin Rechnungen workspace / statement import.
 */

process.env.FUNCTIONS_EMULATOR = "true";

import { expect } from "chai";
import { Timestamp } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getFirestore,
} from "../emulator-helper";
import { adminMarkBillsPaidHandler } from "../../src/invoice/mark_bills_paid";
import { adminRecordStatementImportHandler } from "../../src/invoice/record_statement_import";
import type { BillEntity } from "../../src/invoice/types";

async function seedBill(
  billId: string,
  opts: { paidAt?: Timestamp | null; kind?: "invoice" | "beleg" } = {},
): Promise<void> {
  const db = getFirestore();
  const bill: Partial<BillEntity> = {
    userId: db.collection("users").doc("u1") as never,
    checkouts: [],
    referenceNumber: 42,
    amount: 84,
    currency: "CHF",
    storagePath: null,
    created: Timestamp.now(),
    paidAt: opts.paidAt ?? null,
    paidVia: opts.paidAt ? "raisenow" : null,
    ...(opts.kind ? { kind: opts.kind } : {}),
  };
  await db.collection("bills").doc(billId).set(bill);
}

function adminRequest(data: unknown): CallableRequest<unknown> {
  return {
    data,
    auth: { uid: "admin1", token: { admin: true } },
  } as unknown as CallableRequest<unknown>;
}

describe("adminMarkBillsPaid (integration)", function () {
  this.timeout(20000);

  before(async () => {
    await setupEmulator();
  });
  beforeEach(async () => {
    await clearFirestore();
  });
  after(async () => {
    await teardownEmulator();
  });

  it("requires the admin claim", async () => {
    const request = {
      data: { bills: [{ billId: "b1", paidVia: "ebanking" }] },
      auth: { uid: "user1", token: {} },
    } as unknown as CallableRequest<unknown>;
    try {
      await adminMarkBillsPaidHandler(request);
      expect.fail("should have thrown");
    } catch (err) {
      expect(String(err)).to.contain("Admin access required");
    }
  });

  it("books unpaid invoices with the given channel and value date", async () => {
    await seedBill("b1");
    const paidAtMs = Date.parse("2026-06-28T00:00:00Z");
    const result = await adminMarkBillsPaidHandler(
      adminRequest({ bills: [{ billId: "b1", paidVia: "ebanking", paidAtMs }] }),
    );
    expect(result).to.deep.include({ paid: 1 });
    const snap = await getFirestore().doc("bills/b1").get();
    const bill = snap.data() as BillEntity;
    expect(bill.paidVia).to.equal("ebanking");
    expect(bill.paidAt?.toMillis()).to.equal(paidAtMs);
  });

  it("skips already-paid bills and rejects Belege / unknown ids", async () => {
    await seedBill("paid1", { paidAt: Timestamp.now() });
    await seedBill("beleg1", { kind: "beleg" });
    await seedBill("open1");
    const result = await adminMarkBillsPaidHandler(
      adminRequest({
        bills: [
          { billId: "paid1", paidVia: "ebanking" },
          { billId: "beleg1", paidVia: "ebanking" },
          { billId: "missing", paidVia: "ebanking" },
          { billId: "open1", paidVia: "ebanking" },
        ],
      }),
    );
    expect(result.paid).to.equal(1);
    expect(result.alreadyPaid).to.deep.equal(["paid1"]);
    expect(result.rejected).to.have.members(["beleg1", "missing"]);

    // The already-paid bill keeps its original channel.
    const paidSnap = await getFirestore().doc("bills/paid1").get();
    expect((paidSnap.data() as BillEntity).paidVia).to.equal("raisenow");
  });
});

describe("adminRecordStatementImport (integration)", function () {
  this.timeout(20000);

  before(async () => {
    await setupEmulator();
  });
  beforeEach(async () => {
    await clearFirestore();
  });
  after(async () => {
    await teardownEmulator();
  });

  const stored = async () =>
    (await getFirestore().doc("config/paymentImport").get()).get("reconciledUntil")?.toMillis();

  const OURS = "CH93 0076 2011 6238 5295 7";
  let ibanBefore: string | undefined;
  before(() => {
    ibanBefore = process.env.PAYMENT_IBAN;
    process.env.PAYMENT_IBAN = OURS;
  });
  after(() => {
    if (ibanBefore === undefined) delete process.env.PAYMENT_IBAN;
    else process.env.PAYMENT_IBAN = ibanBefore;
  });

  const period = (from: string, until: string, iban: string | null = "CH9300762011623852957") => ({
    iban,
    fromMs: Date.parse(`${from}T00:00:00Z`),
    untilMs: Date.parse(`${until}T23:59:59Z`),
  });
  const record = (...periods: object[]) =>
    adminRecordStatementImportHandler(adminRequest({ periods }));

  it("requires the admin claim", async () => {
    const request = {
      data: { periods: [period("2026-06-01", "2026-06-30")] },
      auth: { uid: "user1", token: {} },
    } as unknown as CallableRequest<unknown>;
    try {
      await adminRecordStatementImportHandler(request);
      expect.fail("should have thrown");
    } catch (err) {
      expect(String(err)).to.contain("Admin access required");
    }
    expect(await stored()).to.equal(undefined);
  });

  it("moves on with the next statement and never back", async () => {
    const may = period("2026-05-01", "2026-05-31");
    const june = period("2026-06-01", "2026-06-30");
    await record(may);
    expect(await stored()).to.equal(may.untilMs);
    await record(june);
    const again = await record(may);
    expect(again).to.deep.equal({ outcome: "recorded", reconciledUntilMs: june.untilMs });
    expect(await stored()).to.equal(june.untilMs);
  });

  it("stops at a statement nobody imported, between files and inside one", async () => {
    const june = period("2026-06-01", "2026-06-30");
    const august = period("2026-08-01", "2026-08-31");
    await record(june);
    expect(await record(august)).to.deep.equal({
      outcome: "gap",
      reconciledUntilMs: june.untilMs,
    });
    expect(await stored()).to.equal(june.untilMs);
    const july = period("2026-07-01", "2026-07-31");
    expect((await record(august, july)).reconciledUntilMs).to.equal(august.untilMs);
  });

  it("notices a single missing day", async () => {
    await record(period("2026-06-01", "2026-06-30"));
    expect((await record(period("2026-07-02", "2026-07-31"))).outcome).to.equal("gap");
  });

  it("ignores a statement of another account", async () => {
    const other = period("2026-06-01", "2026-06-30", "CH5604835012345678009");
    expect((await record(other)).outcome).to.equal("other-account");
    expect(await stored()).to.equal(undefined);
  });

  it("never claims payments that haven't happened yet", async () => {
    const now = Date.now();
    const result = await record({
      iban: OURS,
      fromMs: now - 1000,
      untilMs: now + 24 * 60 * 60 * 1000,
    });
    expect(result.reconciledUntilMs).to.be.at.most(Date.now());
  });

  it("rejects missing or nonsense periods", async () => {
    const june = period("2026-06-01", "2026-06-30");
    for (const periods of [undefined, [], [null], [{ ...june, untilMs: "x" }], [{ ...june, fromMs: 0 }]]) {
      try {
        await adminRecordStatementImportHandler(adminRequest({ periods }));
        expect.fail("should have thrown");
      } catch (err) {
        expect(String(err)).to.contain("periods[]");
      }
    }
  });
});
