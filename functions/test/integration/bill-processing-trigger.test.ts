// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * @fileoverview Regression coverage for the bill processing triggers
 * (`onBillCreate` post-bill PDF generation + email send) in
 * `functions/src/invoice/bill_triggers.ts`.
 *
 * Companion to issue #158 (Tier 1 launch blocker), scenarios 6–7. Storage
 * (`getStorage().bucket().file(...)`) and Resend are stubbed via sinon —
 * the Storage emulator and Resend HTTPS endpoint are NOT exercised. Tests
 * invoke `tryGeneratePdf` and `trySendEmail` directly to bypass the
 * Firestore trigger wrapper (the Functions emulator is not started).
 */

// Prime defineString/defineSecret params before importing the module under
// test. firebase-functions reads these from process.env at .value() time.
process.env.FUNCTIONS_EMULATOR = "true";
// Real Swiss IBAN required — swissqrbill validates the mod-97 checksum.
// (Mirrors the value seeded in functions/.env.local for local dev.)
process.env.PAYMENT_IBAN = "CH56 0681 4580 1260 0509 7";
process.env.PAYMENT_RECIPIENT_NAME = "Test Recipient";
process.env.PAYMENT_RECIPIENT_STREET = "Teststrasse 1";
process.env.PAYMENT_RECIPIENT_POSTAL_CODE = "8820";
process.env.PAYMENT_RECIPIENT_CITY = "Wädenswil";
process.env.PAYMENT_RECIPIENT_COUNTRY = "CH";
process.env.PAYMENT_CURRENCY = "CHF";
process.env.RESEND_API_KEY = "re_test_fake";
process.env.RESEND_FROM_EMAIL = "OWW Test <test@localhost>";
// Generated templates are addressed as `<env>-<mail>` (ADR-0046).
process.env.RESEND_TEMPLATE_ENV = "test";
process.env.KASSE_EMAIL = "kasse@test.localhost";

import { expect } from "chai";
import { EMAIL_CONTRACT, MAIL_NAMES, type MailName } from "@oww/shared";
import * as sinon from "sinon";
import { Timestamp } from "firebase-admin/firestore";
import * as storageModule from "firebase-admin/storage";
// Resolution-mode ensures the `resend` types match the ESM build that
// the SUT (and our `await import` below) loads. Static `import type` from
// CJS test code would otherwise resolve to the CJS-build types and clash.
type ResendType = (typeof import("resend", { with: { "resolution-mode": "import" } }))["Resend"];
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getFirestore,
} from "../emulator-helper";
import {
  handleBillCreated,
  handleBillUpdated,
  isCommittedAtClose,
  isEmailRetryDue,
  isFreeCheckoutBeleg,
  tryGeneratePdf,
  trySendCancellationNotice,
  trySendEmail,
} from "../../src/invoice/bill_triggers";
import type {
  BillEntity,
} from "../../src/invoice/types";
import type {
  CheckoutEntity,
  CheckoutPersonEntity,
  CheckoutSummaryEntity,
  PaymentMethod,
} from "../../src/types/firestore_entities";

interface FakeFile {
  save: sinon.SinonStub;
  getSignedUrl: sinon.SinonStub;
}

interface FakeBucket {
  file: sinon.SinonStub;
  __files: Map<string, FakeFile>;
}

function makeFakeFile(): FakeFile {
  return {
    save: sinon.stub().resolves(),
    getSignedUrl: sinon.stub().resolves(["https://signed.example/test"]),
  };
}

function makeFakeBucket(): FakeBucket {
  const files = new Map<string, FakeFile>();
  const bucket: FakeBucket = {
    __files: files,
    file: sinon.stub().callsFake((path: string) => {
      let f = files.get(path);
      if (!f) {
        f = makeFakeFile();
        files.set(path, f);
      }
      return f;
    }),
  };
  return bucket;
}

interface SeedBillOptions {
  amount?: number;
  referenceNumber?: number;
  storagePath?: string | null;
  pdfGeneratedAt?: Timestamp | null;
  emailSentAt?: Timestamp | null;
  paymentMethodConfirmationTime?: Timestamp | null;
  paymentMethodConfirmationSource?: BillEntity["paymentMethodConfirmationSource"];
  paidVia?: BillEntity["paidVia"];
  checkoutIds?: string[];
  kind?: "invoice" | "beleg";
  /** Stored on the bill (ADR-0052); omitted seeds a pre-ADR-0052 bill. */
  stored?: Partial<Pick<BillEntity, "paymentMethod" | "document" | "walleeTransactionId" | "walleePaymentBrand">>;
  source?: "checkout" | "membership-renewal";
  // Account holder; the close path copies `checkout.userId` here. Omitted
  // → the shared "u-bill-proc" owner.
  userId?: string;
}

interface SeedCheckoutOptions {
  status?: "open" | "closed";
  persons?: CheckoutPersonEntity[];
  summary?: CheckoutSummaryEntity | null;
  workshopsVisited?: string[];
  // `null` seeds a guest (anonymous) checkout without an account holder —
  // the case that went untested between #487 and #651.
  userId?: string | null;
  paymentMethod?: PaymentMethod | null;
  usageType?: CheckoutEntity["usageType"];
  /** Seeded into the `items` subcollection; catalog ids as plain doc ids. */
  items?: Array<{ catalogId?: string; type?: "machine" | "material" }>;
}

async function seedCheckout(
  checkoutId: string,
  opts: SeedCheckoutOptions = {},
): Promise<void> {
  const db = getFirestore();
  // The functions-side CheckoutEntity.userId is typed non-nullable, but a
  // guest checkout stores null (the web CheckoutDoc type has it right).
  const userRef =
    opts.userId === null
      ? (null as unknown as CheckoutEntity["userId"])
      : db.doc(`users/${opts.userId ?? "u-bill-proc"}`);
  const now = Timestamp.now();

  const checkout: CheckoutEntity = {
    userId: userRef,
    status: opts.status ?? "closed",
    usageType: opts.usageType ?? "regular",
    created: now,
    workshopsVisited: opts.workshopsVisited ?? ["holz"],
    persons: opts.persons ?? [
      { name: "Alice", email: "alice@example.com", userType: "erwachsen" },
    ],
    modifiedBy: null,
    modifiedAt: now,
    closedAt: now,
  };
  if (opts.summary) checkout.summary = opts.summary;
  if (opts.paymentMethod !== undefined) checkout.paymentMethod = opts.paymentMethod;

  await db.collection("checkouts").doc(checkoutId).set(checkout);
  for (const [i, item] of (opts.items ?? []).entries()) {
    await db.collection("checkouts").doc(checkoutId).collection("items").doc(`i${i}`).set({
      workshop: "diverses",
      description: `Item ${i}`,
      origin: "manual",
      type: item.type ?? "material",
      catalogId: item.catalogId ? db.doc(`catalog/${item.catalogId}`) : null,
      created: now,
      quantity: 1,
      unitPrice: 5,
      totalPrice: 5,
    });
  }
}

async function seedUser(
  userId: string,
  opts: { email?: string | null; firstName?: string } = {},
): Promise<void> {
  const db = getFirestore();
  await db.doc(`users/${userId}`).set({
    created: Timestamp.now(),
    firstName: opts.firstName ?? userId,
    lastName: "Test",
    email: opts.email ?? null,
    permissions: [],
    roles: [],
  });
}

async function seedBill(
  billId: string,
  opts: SeedBillOptions = {},
): Promise<BillEntity> {
  const db = getFirestore();
  const checkoutIds = opts.checkoutIds ?? ["co-default"];
  const checkoutRefs = checkoutIds.map((id) =>
    db.collection("checkouts").doc(id),
  );
  const userRef = db.doc(`users/${opts.userId ?? "u-bill-proc"}`);

  const bill: BillEntity = {
    userId: userRef,
    checkouts: checkoutRefs,
    referenceNumber: opts.referenceNumber ?? 12340,
    amount: opts.amount ?? 25.5,
    currency: "CHF",
    storagePath: opts.storagePath ?? null,
    created: Timestamp.now(),
    paidAt: opts.paidVia === "free" ? Timestamp.now() : null,
    paidVia: opts.paidVia ?? null,
    pdfGeneratedAt: opts.pdfGeneratedAt ?? null,
    emailSentAt: opts.emailSentAt ?? null,
    paymentMethodConfirmationTime: opts.paymentMethodConfirmationTime ?? null,
    paymentMethodConfirmationSource: opts.paymentMethodConfirmationSource ?? null,
    kind: opts.kind ?? "invoice",
    aggregatedIntoBillRef: null,
    source: opts.source ?? "checkout",
    ...opts.stored,
  };

  await db.collection("bills").doc(billId).set(bill);
  return bill;
}

async function seedPricingConfig(): Promise<void> {
  const db = getFirestore();
  await db.doc("config/pricing").set({
    workshops: {
      holz: { label: "Holzwerkstatt", order: 1 },
    },
    entryFees: {
      erwachsen: { regular: 15, ermaessigt: 7.5, materialbezug: 0, intern: 0, hangenmoos: 15 },
      kind: { regular: 7.5, ermaessigt: 3.75, materialbezug: 0, intern: 0, hangenmoos: 7.5 },
      firma: { regular: 30, ermaessigt: 15, materialbezug: 0, intern: 0, hangenmoos: 30 },
    },
  });
}

async function getBill(billId: string): Promise<BillEntity> {
  const db = getFirestore();
  const snap = await db.collection("bills").doc(billId).get();
  return snap.data() as BillEntity;
}

async function getOperationsLog(): Promise<
  Array<{ collection: string; docId: string; operation: string; severity: string; message: string }>
> {
  const db = getFirestore();
  const snap = await db.collection("operations_log").get();
  return snap.docs.map((d) => d.data() as never);
}


/**
 * The send carries exactly the contract's variables for its mail (ADR-0046):
 * Resend rejects a send that misses a declared one, and the generated
 * template declares precisely this list.
 */
function expectContractVariables(template: { id: string; variables?: Record<string, string> }) {
  // Longest match: "bill-invoice-visit" is the bill-invoice mail.
  const mail = MAIL_NAMES.filter((m) => template.id.startsWith(`test-${m}`)).sort(
    (a, b) => b.length - a.length,
  )[0] as MailName | undefined;
  expect(mail, `unknown mail ${template.id}`).to.exist;
  if (!mail) return;
  expect(Object.keys(template.variables ?? {}).sort()).to.deep.equal(
    [...EMAIL_CONTRACT[mail].variables].sort(),
  );
}

describe("bill processing triggers (Integration)", () => {
  let getStorageStub: sinon.SinonStub;
  let resendSendStub: sinon.SinonStub;
  let fakeBucket: FakeBucket;
  let ResendCtor: ResendType;

  before(async function () {
    this.timeout(10000);
    await setupEmulator();
    // Match the SUT's `await import("resend")`. Resend ships dual
    // ESM/CJS builds via package.json `exports`; static `import` from
    // CJS test code resolves to the CJS build, while the SUT's dynamic
    // import resolves to the ESM build. Stubbing one prototype does
    // not intercept calls on the other class.
    ({ Resend: ResendCtor } = await import("resend"));
  });

  after(async () => {
    await teardownEmulator();
  });

  beforeEach(async () => {
    await clearFirestore();
    await seedPricingConfig();

    fakeBucket = makeFakeBucket();
    getStorageStub = sinon
      .stub(storageModule, "getStorage")
      .returns({ bucket: () => fakeBucket } as never);

    // Resend's `emails` field is per-instance, not on the prototype.
    // Stub the underlying `post` method on Resend.prototype so any
    // instance constructed inside the SUT is intercepted.
    resendSendStub = sinon
      .stub(ResendCtor.prototype, "post")
      .resolves({ data: { id: "email-123" }, error: null } as never);
  });

  afterEach(() => {
    getStorageStub.restore();
    resendSendStub.restore();
    sinon.restore();
  });

  describe("tryGeneratePdf (PDF generation hook)", () => {
    it("generates PDF, uploads to storage, sets storagePath + pdfGeneratedAt", async function () {
      this.timeout(15000);
      const billId = "bill-pdf-ok";
      await seedCheckout("co-default", {
        summary: { totalPrice: 25.5, entryFees: 15, machineCost: 10.5, materialCost: 0, tip: 0 },
      });
      await seedBill(billId);

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.true;

      // Storage was called with the right path & content type.
      const fileStub = fakeBucket.file as sinon.SinonStub;
      expect(fileStub.calledWith(`invoices/${billId}.pdf`)).to.be.true;
      const file = fakeBucket.__files.get(`invoices/${billId}.pdf`)!;
      expect(file.save.calledOnce).to.be.true;
      const [buffer, options] = file.save.firstCall.args as [Buffer, { contentType: string }];
      expect(Buffer.isBuffer(buffer)).to.be.true;
      expect(buffer.length).to.be.greaterThan(0);
      expect(options.contentType).to.equal("application/pdf");

      // PDF byte signature (regression: catches accidental empty buffer).
      expect(buffer.subarray(0, 4).toString("utf8")).to.equal("%PDF");

      // Bill was updated with storagePath + pdfGeneratedAt.
      const updated = await getBill(billId);
      expect(updated.storagePath).to.equal(`invoices/${billId}.pdf`);
      expect(updated.pdfGeneratedAt).to.not.be.null;
      expect(updated.pdfGeneratedAt).to.be.instanceOf(Timestamp);
    });

    it("is a no-op if storagePath is already set (PDF already generated)", async () => {
      const billId = "bill-pdf-exists";
      await seedCheckout("co-default", {});
      await seedBill(billId, { storagePath: "invoices/already-there.pdf" });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.true;

      const file = fakeBucket.__files.get("invoices/already-there.pdf");
      expect(file?.save.called ?? false, "save not called for existing PDF").to.be.false;
    });

    it("respects the optimistic lock (fresh pdfGeneratedAt) — does not regenerate", async () => {
      const billId = "bill-pdf-locked";
      await seedCheckout("co-default", {});
      // Fresh lock (4 minutes old, < STALE_LOCK_MS = 5 min)
      await seedBill(billId, {
        pdfGeneratedAt: Timestamp.fromMillis(Date.now() - 4 * 60 * 1000),
      });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.false;

      // Bill must not be modified, no upload performed.
      const updated = await getBill(billId);
      expect(updated.storagePath).to.be.null;
      expect(fakeBucket.__files.size, "no file upload attempted").to.equal(0);
    });

    // Issue #426: the create-path tryGeneratePdf sets `pdfGeneratedAt` and
    // never clears it on success, so a finished bill carries a recent
    // timestamp AND a storagePath. When the user acks TWINT within
    // STALE_LOCK_MS (the common case), onBillUpdate's force-regen used to
    // see that fresh timestamp as a held lock and bail BEFORE regenerating
    // — leaving the create-time QR rechnung PDF attached while the email
    // already branded itself TWINT. force:true must bypass BOTH the
    // storagePath short-circuit AND the fresh-lock check and regenerate.
    it("force:true regenerates past a fresh lock + existing storagePath, producing the TWINT PDF (#426)", async function () {
      this.timeout(15000);
      const billId = "bill-426-twint-regen";
      // Checkout records the TWINT method (as the close writes it).
      await seedCheckout("co-default", {
        paymentMethod: "raisenow",
        summary: { totalPrice: 25.5, entryFees: 15, machineCost: 10.5, materialCost: 0, tip: 0 },
      });
      // Mimic a just-created bill: storagePath set (create-time QR PDF) and
      // a fresh (1-minute-old) pdfGeneratedAt lock that was never cleared.
      await seedBill(billId, {
        storagePath: `invoices/${billId}.pdf`,
        pdfGeneratedAt: Timestamp.fromMillis(Date.now() - 60 * 1000),
      });

      const ok = await tryGeneratePdf(billId, { force: true });
      expect(ok).to.be.true;

      // The PDF must have been re-rendered and re-uploaded.
      const file = fakeBucket.__files.get(`invoices/${billId}.pdf`)!;
      expect(file.save.called, "force-regen must re-save the PDF").to.be.true;
      const [buffer] = file.save.lastCall.args as [Buffer];
      expect(buffer.subarray(0, 4).toString("utf8")).to.equal("%PDF");

      // The regenerated PDF reflects TWINT: Quittung title, no QR slip.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pdfParse = require("pdf-parse") as (b: Buffer) => Promise<{ text: string }>;
      const { text } = await pdfParse(buffer);
      expect(text).to.include("Quittung Self-Checkout");
      expect(text).to.include("Zahlweise: TWINT");
      expect(text).to.not.include("Empfangsschein");
      expect(text).to.not.include("Zahlteil");
      expect(text).to.not.include("Zahlbar innert 30 Tagen");
    });

    it("clears stale lock (> 5 min old) and re-runs PDF generation", async function () {
      this.timeout(15000);
      const billId = "bill-pdf-stale";
      await seedCheckout("co-default", {
        summary: { totalPrice: 10, entryFees: 10, machineCost: 0, materialCost: 0, tip: 0 },
      });
      await seedBill(billId, {
        pdfGeneratedAt: Timestamp.fromMillis(Date.now() - 6 * 60 * 1000),
      });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.true;

      const updated = await getBill(billId);
      expect(updated.storagePath).to.equal(`invoices/${billId}.pdf`);
    });

    // Issue #269: a registered (logged-in) non-firma user whose user doc
    // carries `billingAddress` gets the full address rendered in the PDF
    // recipient block. We assert by parsing the generated PDF text.
    it("renders registered-user billing address from user doc (#269)", async function () {
      this.timeout(15000);
      const db = getFirestore();

      // Seed the registered user with a billingAddress on their user doc.
      const userId = "u-registered-269";
      await db.collection("users").doc(userId).set({
        created: Timestamp.now(),
        firstName: "Mike",
        lastName: "Schneider",
        email: "mike@example.com",
        permissions: [],
        roles: [],
        userType: "erwachsen",
        billingAddress: {
          company: "",
          street: "Bahnhofstrasse 7",
          zip: "8820",
          city: "Wädenswil",
        },
      });
      const userRef = db.collection("users").doc(userId);

      const billId = "bill-269-registered-user";
      await seedCheckout("co-default", {
        userId,
        persons: [
          {
            name: "Mike Schneider",
            email: "mike@example.com",
            userType: "erwachsen",
            userRef,
          },
        ],
        summary: { totalPrice: 40, entryFees: 15, machineCost: 25, materialCost: 0, tip: 0 },
      });
      // The close path copies checkout.userId onto the bill; the recipient
      // resolves from that account holder (#658), not from persons[].userRef.
      await seedBill(billId, { userId });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.true;

      const file = fakeBucket.__files.get(`invoices/${billId}.pdf`)!;
      const [buffer] = file.save.firstCall.args as [Buffer];
      // Parse text out of the buffer with pdf-parse for the address assertions.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pdfParse = require("pdf-parse") as (b: Buffer) => Promise<{ text: string }>;
      const { text } = await pdfParse(buffer);

      expect(text).to.include("Mike Schneider");
      expect(text).to.include("Bahnhofstrasse 7");
      expect(text).to.include("8820 Wädenswil");
      // Issue #269 review: the user-doc billingAddress also feeds the
      // Swiss QR bill "Zahlbar durch" debtor section. End-to-end coverage:
      // street must appear in BOTH the recipient block and the QR debtor.
      const streetMatches = text.split("Bahnhofstrasse 7").length - 1;
      expect(
        streetMatches,
        "Bahnhofstrasse 7 must appear in both the recipient block and the QR debtor",
      ).to.be.greaterThan(1);
    });

    // Issue #658: persons without a `userRef` — the shape of every checkout
    // closed before #741. The recipient resolves from the account holder
    // (`checkout.userId`, copied to `bill.userId`), never from the roster.
    it("member address renders from checkout.userId when persons carry no userRef (#658)", async function () {
      this.timeout(15000);
      const db = getFirestore();

      const userId = "u-member-658";
      await db.collection("users").doc(userId).set({
        created: Timestamp.now(),
        firstName: "Mira",
        lastName: "Mitglied",
        email: "mira@example.com",
        permissions: [],
        roles: [],
        userType: "erwachsen",
        billingAddress: {
          company: "",
          street: "Seestrasse 12",
          zip: "8820",
          city: "Wädenswil",
        },
      });

      const billId = "bill-658-member-no-userref";
      await seedCheckout("co-default", {
        userId,
        // Post-close production shape: name/email/userType only.
        persons: [
          { name: "Mira Mitglied", email: "mira@example.com", userType: "erwachsen" },
        ],
        summary: { totalPrice: 40, entryFees: 15, machineCost: 25, materialCost: 0, tip: 0 },
      });
      await seedBill(billId, { userId });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.true;

      const file = fakeBucket.__files.get(`invoices/${billId}.pdf`)!;
      const [buffer] = file.save.firstCall.args as [Buffer];
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pdfParse = require("pdf-parse") as (b: Buffer) => Promise<{ text: string }>;
      const { text } = await pdfParse(buffer);

      expect(text).to.include("Mira Mitglied");
      expect(text).to.include("8820 Wädenswil");
      // Street in the recipient block AND the QR "Zahlbar durch" debtor —
      // the Swiss QR-bill prints the debtor twice (Empfangsschein + Zahlteil).
      const streetMatches = text.split("Seestrasse 12").length - 1;
      expect(
        streetMatches,
        "Seestrasse 12 must appear in the recipient block and both QR debtor sections",
      ).to.equal(3);
    });

    // Issues #269/#658: an anonymous walk-in (eager-anon checkout with
    // `userId: null`, no userRef, no address) gets a name-only recipient
    // block — the name appears above the title AND in the Nutzungsgebühren
    // table, but no address lines and no QR debtor.
    it("anonymous person without userRef or holder: name-only recipient block (#269, #658)", async function () {
      this.timeout(15000);
      const billId = "bill-269-anon";
      await seedCheckout("co-default", {
        userId: null,
        persons: [
          { name: "Anon User", email: "anon@example.com", userType: "erwachsen" },
        ],
        summary: { totalPrice: 15, entryFees: 15, machineCost: 0, materialCost: 0, tip: 0 },
      });
      await seedBill(billId);

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.true;

      const file = fakeBucket.__files.get(`invoices/${billId}.pdf`)!;
      const [buffer] = file.save.firstCall.args as [Buffer];
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pdfParse = require("pdf-parse") as (b: Buffer) => Promise<{ text: string }>;
      const { text } = await pdfParse(buffer);

      // Recipient block + Nutzungsgebühren row; a third hit would mean the
      // QR debtor was populated without an address.
      const nameMatches = text.split("Anon User").length - 1;
      expect(
        nameMatches,
        "Anon User should appear in the recipient block and Nutzungsgebühren only",
      ).to.equal(2);
      expect(text).to.not.include("Bahnhofstrasse");
    });

    // Issue #364: a bill may reference a checkout that no longer exists
    // (e2e clearCollections / cleanupAbandonedCheckouts #318 / admin
    // delete). Previously `doc.data().persons` threw, masquerading as a
    // real PDF failure. The surviving checkouts must still render.
    it("renders surviving checkouts when one referenced checkout is missing (#364)", async function () {
      this.timeout(15000);
      const billId = "bill-364-partial-missing";
      // Seed only one of the two referenced checkouts.
      await seedCheckout("co-present-364", {
        persons: [
          { name: "Present Person", email: "present@example.com", userType: "erwachsen" },
        ],
        summary: { totalPrice: 15, entryFees: 15, machineCost: 0, materialCost: 0, tip: 0 },
      });
      // "co-missing-364" is referenced but never seeded.
      await seedBill(billId, { checkoutIds: ["co-present-364", "co-missing-364"] });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.true;

      const file = fakeBucket.__files.get(`invoices/${billId}.pdf`)!;
      expect(file.save.calledOnce).to.be.true;
      const [buffer] = file.save.firstCall.args as [Buffer];
      expect(buffer.subarray(0, 4).toString("utf8")).to.equal("%PDF");

      // The surviving checkout's person renders in the PDF text.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pdfParse = require("pdf-parse") as (b: Buffer) => Promise<{ text: string }>;
      const { text } = await pdfParse(buffer);
      expect(text).to.include("Present Person");

      const updated = await getBill(billId);
      expect(updated.storagePath).to.equal(`invoices/${billId}.pdf`);

      // No operations_log error — this is an expected lifecycle skip.
      const log = await getOperationsLog();
      const pdfErrors = log.filter((e) => e.operation === "pdf_generate");
      expect(pdfErrors, "partial-missing must not log a PDF error").to.have.length(0);
    });

    // Issue #364: when NONE of the referenced checkouts remain, the PDF is
    // skipped (not errored). Critically: no operations_log entry, so this
    // doesn't mask genuine PDF failures.
    it("skips PDF without operations_log when all referenced checkouts are missing (#364)", async function () {
      this.timeout(15000);
      const billId = "bill-364-all-missing";
      // Reference a checkout that is never seeded.
      await seedBill(billId, { checkoutIds: ["co-never-seeded-364"] });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.false;

      // No PDF saved.
      const file = fakeBucket.__files.get(`invoices/${billId}.pdf`);
      expect(file?.save.called ?? false, "no PDF save when all checkouts missing").to.be.false;

      // Lock released so retries can pick it up if a checkout reappears.
      const updated = await getBill(billId);
      expect(updated.pdfGeneratedAt).to.be.null;
      expect(updated.storagePath).to.be.null;

      // The regression lock: NO operations_log entry for pdf_generate.
      const log = await getOperationsLog();
      const pdfErrors = log.filter((e) => e.operation === "pdf_generate");
      expect(
        pdfErrors,
        "all-missing must not write an operations_log error",
      ).to.have.length(0);
    });

    it("releases the lock on PDF save failure and writes operations_log", async function () {
      this.timeout(15000);
      const billId = "bill-pdf-fail";
      await seedCheckout("co-default", {
        summary: { totalPrice: 10, entryFees: 10, machineCost: 0, materialCost: 0, tip: 0 },
      });
      await seedBill(billId);

      // Make the file.save() throw on first access
      (fakeBucket.file as sinon.SinonStub).callsFake((path: string) => {
        const f = makeFakeFile();
        f.save = sinon.stub().rejects(new Error("storage offline"));
        fakeBucket.__files.set(path, f);
        return f;
      });

      const ok = await tryGeneratePdf(billId);
      expect(ok).to.be.false;

      const updated = await getBill(billId);
      // Lock released so retries can pick it up.
      expect(updated.pdfGeneratedAt).to.be.null;
      expect(updated.storagePath).to.be.null;

      const log = await getOperationsLog();
      const pdfErrors = log.filter((e) => e.operation === "pdf_generate");
      expect(pdfErrors).to.have.length(1);
      expect(pdfErrors[0].docId).to.equal(billId);
      expect(pdfErrors[0].severity).to.equal("error");
      expect(pdfErrors[0].message).to.contain("storage offline");
    });
  });

  describe("trySendEmail (email delivery hook)", () => {
    it("skips sending when FUNCTIONS_EMULATOR=true (safety net)", async () => {
      const billId = "bill-skip-emul";
      await seedCheckout("co-default", {});
      await seedBill(billId, { storagePath: "invoices/foo.pdf" });

      const ok = await trySendEmail(billId);
      expect(ok).to.be.true;
      expect(resendSendStub.called, "Resend.send NOT invoked in emulator").to.be
        .false;

      const updated = await getBill(billId);
      expect(updated.emailSentAt).to.be.null;
    });

    describe("non-emulator path", () => {
      let savedEmulatorEnv: string | undefined;

      beforeEach(() => {
        savedEmulatorEnv = process.env.FUNCTIONS_EMULATOR;
        delete process.env.FUNCTIONS_EMULATOR;
      });

      afterEach(() => {
        if (savedEmulatorEnv === undefined) {
          delete process.env.FUNCTIONS_EMULATOR;
        } else {
          process.env.FUNCTIONS_EMULATOR = savedEmulatorEnv;
        }
      });

      it("sends email via Resend with correct payload shape", async () => {
        const billId = "bill-email-ok";
        // Recipient is resolved from the checkout's account holder
        // (checkout.userId), so seed that user with the email.
        await seedUser("u-alice", { email: "alice@example.com", firstName: "Alice" });
        await seedCheckout("co-default", {
          userId: "u-alice",
          persons: [
            { name: "Alice Adult", email: "alice@example.com", userType: "erwachsen" },
          ],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-email-ok.pdf",
          referenceNumber: 70,
          amount: 42.5,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.true;
        expect(resendSendStub.calledOnce).to.be.true;

        // Resend SDK pipes send() through post("/emails", parsedPayload, options).
        const [path, entity] = resendSendStub.firstCall.args as [
          string,
          {
            from: string;
            to: string;
            template: { id: string; variables: Record<string, string> };
            attachments: Array<{ path: string; filename: string }>;
          },
        ];
        expect(path).to.equal("/emails");
        expect(entity.from).to.equal("OWW Test <test@localhost>");
        expect(entity.to).to.equal("alice@example.com");
        expect(entity.template.id).to.equal("test-bill-invoice-visit");
        expectContractVariables(entity.template);
        expect(entity.template.variables.RECIPIENT_NAME).to.equal("Alice Adult");
        expect(entity.template.variables.INVOICE_NUMBER).to.equal("RE-000007");
        expect(entity.template.variables.AMOUNT).to.equal("42.50");
        expect(entity.template.variables.CURRENCY).to.equal("CHF");
        expect(entity.template.variables.CHECKOUT_DATE).to.be.a("string").and.not.be.empty;

        expect(entity.attachments).to.have.length(1);
        expect(entity.attachments[0].path).to.equal("https://signed.example/test");
        expect(entity.attachments[0].filename).to.equal("Rechnung-RE-000007.pdf");

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.instanceOf(Timestamp);
      });

      it("does NOT send and returns true when recipient email is missing", async () => {
        const billId = "bill-no-email";
        // Recipient is the account holder (checkout.userId defaults to
        // u-bill-proc, which has no seeded user doc) → no email → skip.
        await seedCheckout("co-default", {
          persons: [{ name: "Anon", email: "", userType: "kind" }],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-no-email.pdf",
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        expect(isEmailRetryDue(await getBill(billId)), "due before the attempt").to.be.true;

        const ok = await trySendEmail(billId);
        expect(ok).to.be.true; // Nothing to retry
        expect(resendSendStub.called, "Resend not called").to.be.false;

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.null;
        // Marked once so the hourly sweep stops re-trying / re-logging (#651).
        expect(updated.emailSkippedReason).to.equal("no-recipient");
        expect(isEmailRetryDue(updated), "retry gate honours the mark").to.be.false;
      });

      it("mails the invoice to the guest's e-mail when the checkout has no account holder (#651)", async () => {
        const billId = "bill-guest";
        await seedCheckout("co-default", {
          userId: null,
          persons: [
            { name: "Gast Gabi", email: "guest@example.com", userType: "erwachsen" },
          ],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-guest.pdf",
          referenceNumber: 70,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.true;
        expect(resendSendStub.calledOnce, "Resend invoked for the guest").to.be.true;

        const [, entity] = resendSendStub.firstCall.args as [
          string,
          { to: string; template: { variables: Record<string, string> } },
        ];
        expect(entity.to).to.equal("guest@example.com");
        expect(entity.template.variables.RECIPIENT_NAME).to.equal("Gast Gabi");

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.instanceOf(Timestamp);
        expect(updated.emailSkippedReason).to.be.undefined;
      });

      it("still mails the account holder, not a roster e-mail, when there is an account holder (#471 guard)", async () => {
        const billId = "bill-holder-wins";
        await seedUser("u-alice", { email: "alice@example.com", firstName: "Alice" });
        await seedCheckout("co-default", {
          userId: "u-alice",
          persons: [
            { name: "Someone Else", email: "other@example.com", userType: "erwachsen" },
          ],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-holder-wins.pdf",
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        expect(await trySendEmail(billId)).to.be.true;
        expect(resendSendStub.calledOnce).to.be.true;
        const [, entity] = resendSendStub.firstCall.args as [string, { to: string }];
        expect(entity.to).to.equal("alice@example.com");
      });

      it("returns true without resolving or sending once a bill is marked emailSkippedReason (#651)", async () => {
        const billId = "bill-marked";
        // The checkout DOES have a mailable guest — proves the early return
        // fires before the resolver, not that the resolver came up empty.
        await seedCheckout("co-default", {
          userId: null,
          persons: [
            { name: "Gast Gabi", email: "guest@example.com", userType: "erwachsen" },
          ],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-marked.pdf",
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });
        await getFirestore()
          .doc(`bills/${billId}`)
          .update({ emailSkippedReason: "no-recipient" });

        expect(await trySendEmail(billId)).to.be.true;
        expect(resendSendStub.called, "Resend not called").to.be.false;

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.null;
        expect(updated.emailSkippedReason).to.equal("no-recipient");
      });

      it("sends to the account holder when an account-less member remains on the roster (#471)", async () => {
        const billId = "bill-account-holder";
        // Reported scenario: an account-less child (Lia, no email) was
        // rostered via the kiosk, and the owner (Mum) removed themselves
        // from `persons` — only the child remains. checkout.userId still
        // points at the family owner. Per ADR-0048 the receipt must always
        // go to the account holder, never the roster member.
        await seedUser("u-mum", { email: "mum@example.com", firstName: "Mum" });

        const db = getFirestore();
        await seedCheckout("co-default", {
          userId: "u-mum",
          persons: [
            {
              name: "Lia",
              email: "",
              userType: "kind",
              userRef: db.doc("users/u-lia"),
            },
          ],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-account-holder.pdf",
          referenceNumber: 90,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.true;
        expect(resendSendStub.calledOnce, "Resend invoked").to.be.true;

        const [, entity] = resendSendStub.firstCall.args as [
          string,
          { to: string; template: { variables: Record<string, string> } },
        ];
        // Email goes to the account holder; the visiting child's name stays
        // on the receipt so the owner sees whose visit it was.
        expect(entity.to).to.equal("mum@example.com");
        expect(entity.template.variables.RECIPIENT_NAME).to.equal("Lia");

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.instanceOf(Timestamp);
      });

      it("skips when the account holder has no email and the roster member has none (#471)", async () => {
        const billId = "bill-no-recipient";
        // Account holder has no email and the rostered member has none
        // either → resolver returns null → skip, nothing to retry.
        await seedUser("u-noemail", { email: null, firstName: "NoEmail" });

        const db = getFirestore();
        await seedCheckout("co-default", {
          userId: "u-noemail",
          persons: [
            {
              name: "Orphan",
              email: "",
              userType: "kind",
              userRef: db.doc("users/u-orphan"),
            },
          ],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-no-recipient.pdf",
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.true; // Nothing to retry
        expect(resendSendStub.called, "Resend not called").to.be.false;

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.null;
        expect(updated.emailSkippedReason).to.equal("no-recipient");
      });

      it("releases lock and writes operations_log on Resend failure", async () => {
        const billId = "bill-email-fail";
        // Recipient resolves from the account holder (checkout.userId).
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-email-fail.pdf",
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        // Override stub to return error
        resendSendStub.resolves({
          data: null,
          error: { name: "validation_error", message: "bad recipient" },
        } as never);

        const ok = await trySendEmail(billId);
        expect(ok).to.be.false;

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.null; // lock released for retry

        const log = await getOperationsLog();
        const emailErrors = log.filter((e) => e.operation === "email_send");
        expect(emailErrors).to.have.length(1);
        expect(emailErrors[0].docId).to.equal(billId);
        expect(emailErrors[0].severity).to.equal("error");
      });

      it("is idempotent: does not re-send when emailSentAt is already set", async () => {
        const billId = "bill-email-already";
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-email-already.pdf",
          emailSentAt: Timestamp.now(),
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.false; // not re-sent
        expect(resendSendStub.called, "Resend not called for already-sent").to.be.false;
      });

      it("does nothing if PDF storagePath is missing (cannot attach)", async () => {
        const billId = "bill-no-pdf";
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: null,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.false;
        expect(resendSendStub.called).to.be.false;
      });

      // Issue #251: email is gated on the customer's ack — un-acked
      // bills must not send, even if PDF + recipient are present.
      it("skips sending when paymentMethodConfirmationTime is null (#251)", async () => {
        const billId = "bill-no-ack";
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-no-ack.pdf",
          paymentMethodConfirmationTime: null,
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.false;
        expect(resendSendStub.called, "Resend not called for un-acked bill").to
          .be.false;
      });

      it("mails a CHF 0 Beleg on the free template, attached as Beleg-BL-… (BIL-8, #790)", async () => {
        const billId = "bill-free";
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-free.pdf",
          referenceNumber: 120,
          amount: 0,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "auto",
          paidVia: "free",
          stored: { paymentMethod: null, document: "beleg" },
        });

        expect(await trySendEmail(billId)).to.be.true;
        expect(resendSendStub.calledOnce).to.be.true;
        const [, entity] = resendSendStub.firstCall.args as [
          string,
          {
            to: string;
            template: { id: string; variables: Record<string, string> };
            attachments: Array<{ filename: string }>;
          },
        ];
        expect(entity.to).to.equal("payer@example.com");
        expect(entity.template.id).to.equal("test-bill-free-visit");
        expectContractVariables(entity.template);
        expect(entity.template.variables.INVOICE_NUMBER).to.equal("BL-000012");
        expect(entity.attachments[0].filename).to.equal("Beleg-BL-000012.pdf");
      });

      it("routes a CHF 0 bill minted before ADR-0052 to the free template too", async () => {
        const billId = "bill-free-legacy";
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-free-legacy.pdf",
          amount: 0,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "auto",
          paidVia: "free",
        });

        await trySendEmail(billId);
        const [, entity] = resendSendStub.firstCall.args as [
          string,
          { template: { id: string } },
        ];
        expect(entity.template.id).to.equal("test-bill-free-visit");
      });

      it("does not mail a CHF 0 renewal bill (no checkout Beleg)", async () => {
        const billId = "bill-free-renewal";
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-free-renewal.pdf",
          amount: 0,
          source: "membership-renewal",
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "auto",
          paidVia: "free",
        });

        expect(await trySendEmail(billId)).to.be.false;
        expect(resendSendStub.called).to.be.false;
      });

      it("does not mail a CHF 0 Beleg without a recipient (BIL-37)", async () => {
        const billId = "bill-free-no-recipient";
        await seedUser("u-bill-proc", {});
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-free-no-recipient.pdf",
          amount: 0,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "auto",
          paidVia: "free",
        });

        expect(await trySendEmail(billId)).to.be.true;
        expect(resendSendStub.called).to.be.false;
        expect((await getBill(billId)).emailSkippedReason).to.equal("no-recipient");
      });

      it("picks the receipt mail for a TWINT bill issued before #763 (Quittung, BIL-46)", async () => {
        const billId = "bill-twint";
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {
          paymentMethod: "raisenow",
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-twint.pdf",
          referenceNumber: 110,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
        });

        await trySendEmail(billId);
        const [, entity] = resendSendStub.firstCall.args as [
          string,
          {
            template: { id: string };
            attachments: Array<{ filename: string }>;
          },
        ];
        expect(entity.template.id).to.equal("test-bill-receipt-visit");
        expectContractVariables(entity.template);
        // The PDF inside is a "Quittung Self-Checkout" (#426) — the
        // attachment filename must match the document type, mirroring the
        // Beleg filename contract from #405.
        expect(entity.attachments[0].filename).to.equal("Quittung-RE-000011.pdf");
      });

      for (const [brand, label] of [["Visa", "Visa"], [null, "Zahlterminal"]] as const) {
        it(`labels a terminal receipt mail "${label}" when Wallee reports ${brand ?? "no brand"} (BIL-11)`, async () => {
          const billId = "bill-terminal";
          await seedUser("u-bill-proc", { email: "payer@example.com" });
          await seedCheckout("co-default", { paymentMethod: "wallee_terminal" });
          await seedBill(billId, {
            storagePath: "invoices/bill-terminal.pdf",
            referenceNumber: 110,
            paymentMethodConfirmationTime: Timestamp.now(),
            paymentMethodConfirmationSource: "terminal",
            paidVia: "wallee_terminal",
            stored: {
              paymentMethod: "wallee_terminal",
              document: "quittung",
              walleeTransactionId: 4711,
              walleePaymentBrand: brand,
            },
          });

          await trySendEmail(billId);
          const [, entity] = resendSendStub.firstCall.args as [
            string,
            { template: { id: string; variables: Record<string, string> } },
          ];
          expect(entity.template.id).to.equal("test-bill-receipt-visit");
          expectContractVariables(entity.template);
          expect(entity.template.variables.PAYMENT_LABEL).to.equal(label);
        });
      }

      it("mails a TWINT Beleg on its own template, attached as Beleg-BL-… (#763)", async () => {
        const billId = "bill-twint-beleg";
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {
          paymentMethod: "raisenow",
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-twint-beleg.pdf",
          referenceNumber: 110,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "user",
          stored: { paymentMethod: "raisenow", document: "beleg" },
        });

        await trySendEmail(billId);
        const [, entity] = resendSendStub.firstCall.args as [
          string,
          {
            template: { id: string };
            attachments: Array<{ filename: string }>;
          },
        ];
        expect(entity.template.id).to.equal("test-bill-paid-beleg-visit");
        expectContractVariables(entity.template);
        expect(entity.attachments[0].filename).to.equal("Beleg-BL-000011.pdf");
      });

      // Issue #660: a membership or badge bought at the kiosk is no visit,
      // so its mail must not say "Danke für deinen Besuch".
      describe("checkout kind (#660)", () => {
        async function sendFor(
          opts: SeedCheckoutOptions,
        ): Promise<{ id: string; variables: Record<string, string> }> {
          const db = getFirestore();
          await db.doc("config/catalog-references").set({
            membership: db.doc("catalog/membership-sku"),
          });
          await seedUser("u-bill-proc", { email: "payer@example.com" });
          await seedCheckout("co-default", opts);
          await seedBill("bill-kind", {
            storagePath: "invoices/bill-kind.pdf",
            referenceNumber: 120,
            paymentMethodConfirmationTime: Timestamp.now(),
            paymentMethodConfirmationSource: "user",
          });
          expect(await trySendEmail("bill-kind")).to.be.true;
          const [, entity] = resendSendStub.firstCall.args as [
            string,
            { template: { id: string; variables: Record<string, string> } },
          ];
          expectContractVariables(entity.template);
          return entity.template;
        }

        it("a membership-only checkout gets the membership wording", async () => {
          const template = await sendFor({
            paymentMethod: "rechnung",
            usageType: "materialbezug",
            items: [{ catalogId: "membership-sku" }],
          });
          expect(template.id).to.equal("test-bill-invoice-membership");
        });

        it("a badge-only checkout is a purchase, with the method's label on the receipt", async () => {
          const template = await sendFor({
            paymentMethod: "raisenow",
            usageType: "materialbezug",
            items: [{ catalogId: "badge-sku" }],
          });
          expect(template.id).to.equal("test-bill-receipt-purchase");
          expect(template.variables.PAYMENT_LABEL).to.equal("TWINT");
        });

        it("a machine item keeps a materialbezug checkout a visit", async () => {
          const template = await sendFor({
            paymentMethod: "rechnung",
            usageType: "materialbezug",
            items: [{ catalogId: "laser", type: "machine" }],
          });
          expect(template.id).to.equal("test-bill-invoice-visit");
        });

        it("strips markup from user-supplied values", async () => {
          const template = await sendFor({
            paymentMethod: "rechnung",
            persons: [{ name: "<b>Eve</b> & Co", email: "eve@example.com", userType: "erwachsen" }],
          });
          expect(template.variables.RECIPIENT_NAME).to.equal("bEve/b & Co");
        });
      });

      // Issue #323: a membership-renewal bill is minted with paymentMethod
      // "rechnung" by the renewalInvoicer cron. Without the bill.source
      // branch it would fall through to the QR-Rechnung template and read
      // as a Self-Checkout visit — it must pick the renewal letter instead.
      it("picks the membership-renewal template for bill.source 'membership-renewal'", async () => {
        const billId = "bill-renewal";
        await seedUser("u-bill-proc", { email: "member@example.com" });
        await seedCheckout("co-default", {
          paymentMethod: "rechnung",
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-renewal.pdf",
          referenceNumber: 210,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "auto",
          source: "membership-renewal",
        });

        await trySendEmail(billId);
        const [, entity] = resendSendStub.firstCall.args as [
          string,
          {
            template: { id: string; variables: Record<string, string> };
            attachments: Array<{ filename: string }>;
          },
        ];
        expect(entity.template.id).to.equal("test-membership-renewal");
        expectContractVariables(entity.template);
        // A renewal is a payable Rechnung — filename keeps the prefix.
        expect(entity.attachments[0].filename).to.equal("Rechnung-RE-000021.pdf");
      });

      it("picks the dedicated Sammelrechnung invoice template for monthly-acked invoice (aggregated bill, #245/#502)", async () => {
        // Post-#245 a `kind: "invoice"` bill whose linked checkout has
        // paymentMethod "monthly" is the aggregated Sammelrechnung
        // emitted by monthlyBillRun. This is the actual payable invoice,
        // so (post-#502) it gets its own bill-sammelrechnung mail rather
        // than sharing the per-visit Beleg's "charge queued" template — the
        // copy is wrong for a "this IS your invoice" email. Per-visit Belege
        // use bill-beleg, covered separately below (#405).
        // A pre-ADR-0052 aggregate over two visits (a one-visit one keeps
        // the "Rechnung" it was printed as).
        const billId = "bill-sammelrechnung";
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {
          paymentMethod: "monthly",
        });
        await seedCheckout("co-2", { paymentMethod: "monthly" });
        await seedBill(billId, {
          storagePath: "invoices/bill-sammelrechnung.pdf",
          referenceNumber: 120,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "auto",
          kind: "invoice",
          checkoutIds: ["co-default", "co-2"],
        });

        await trySendEmail(billId);
        const [, entity] = resendSendStub.firstCall.args as [
          string,
          { template: { id: string } },
        ];
        expect(entity.template.id).to.equal("test-bill-sammelrechnung");
        expectContractVariables(entity.template);
      });

      it("defaults to QR-Rechnung template when paymentMethod is null (legacy bill, no method on the checkout)", async () => {
        const billId = "bill-default-template";
        await seedUser("u-bill-proc", { email: "payer@example.com" });
        await seedCheckout("co-default", {});
        await seedBill(billId, {
          storagePath: "invoices/bill-default-template.pdf",
          referenceNumber: 130,
          paymentMethodConfirmationTime: Timestamp.now(),
          paymentMethodConfirmationSource: "auto",
        });

        await trySendEmail(billId);
        const [, entity] = resendSendStub.firstCall.args as [
          string,
          { template: { id: string } },
        ];
        expect(entity.template.id).to.equal("test-bill-invoice-visit");
        expectContractVariables(entity.template);
      });

      // Issue #405: a per-visit Beleg (member picked the "Sammelrechnung"
      // payment method at checkout) must email a *receipt* — the Beleg
      // mail (bill-beleg, the "charge queued" notice), a BL-… reference,
      // and a Beleg-named attachment — even though it carries no
      // payment-method ack stamp (the kind transition is its commit). NOT
      // the bill-sammelrechnung mail — that's the aggregated, payable
      // invoice from monthlyBillRun, covered in the test above.
      it("emails a per-visit Beleg as a receipt with the Beleg template, not the Sammelrechnung invoice template (#405)", async () => {
        const billId = "bill-beleg-email";
        // Recipient is the account holder; the visiting person's name still
        // drives RECIPIENT_NAME from persons[0].
        await seedUser("u-bea", { email: "bea@example.com", firstName: "Bea" });
        await seedCheckout("co-default", {
          userId: "u-bea",
          paymentMethod: "monthly",
          persons: [
            { name: "Bea Beleg", email: "bea@example.com", userType: "erwachsen" },
          ],
        });
        await seedBill(billId, {
          storagePath: "invoices/bill-beleg-email.pdf",
          referenceNumber: 140,
          amount: 18,
          kind: "beleg",
          // No paymentMethodConfirmationTime — a Beleg never gets one.
          paymentMethodConfirmationTime: null,
        });

        const ok = await trySendEmail(billId);
        expect(ok).to.be.true;
        expect(resendSendStub.calledOnce).to.be.true;

        const [, entity] = resendSendStub.firstCall.args as [
          string,
          {
            to: string;
            template: { id: string; variables: Record<string, string> };
            attachments: Array<{ filename: string }>;
          },
        ];
        expect(entity.to).to.equal("bea@example.com");
        expect(entity.template.id).to.equal("test-bill-beleg-visit");
        expectContractVariables(entity.template);
        expect(entity.template.variables.INVOICE_NUMBER).to.equal("BL-000014");
        expect(entity.attachments[0].filename).to.equal("Beleg-BL-000014.pdf");

        const updated = await getBill(billId);
        expect(updated.emailSentAt).to.be.instanceOf(Timestamp);
      });
    });
  });

  describe("correction / cancellation mails (ADR-0042, non-emulator path)", () => {
    let savedEmulatorEnv: string | undefined;
    beforeEach(() => {
      savedEmulatorEnv = process.env.FUNCTIONS_EMULATOR;
      delete process.env.FUNCTIONS_EMULATOR;
    });
    afterEach(() => {
      if (savedEmulatorEnv === undefined) {
        delete process.env.FUNCTIONS_EMULATOR;
      } else {
        process.env.FUNCTIONS_EMULATOR = savedEmulatorEnv;
      }
    });

    interface SentEntity {
      to: string;
      template: { id: string; variables: Record<string, string> };
      attachments?: Array<{ path: string; filename: string }>;
    }
    function sentEntity(): SentEntity {
      return resendSendStub.firstCall.args[1] as SentEntity;
    }
    async function seedRecipient(): Promise<void> {
      await seedUser("u-alice", { email: "alice@example.com", firstName: "Alice" });
      await seedCheckout("co-default", {
        userId: "u-alice",
        persons: [{ name: "Alice Adult", email: "alice@example.com", userType: "erwachsen" }],
      });
    }

    it("trySendEmail: a cancelled bill is never mailed and reports nothing to retry", async () => {
      await seedRecipient();
      await seedBill("bill-cancelled", {
        storagePath: "invoices/x.pdf",
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "user",
      });
      await getFirestore().doc("bills/bill-cancelled").update({
        cancelledAt: Timestamp.now(),
        cancelledBy: "admin-1",
        cancellationReason: "Falsch erfasst",
      });
      expect(await trySendEmail("bill-cancelled")).to.be.true;
      expect(resendSendStub.called).to.be.false;
      expect((await getBill("bill-cancelled")).emailSentAt).to.be.null;
    });

    it("trySendEmail: a replacement Beleg inside a Sammelrechnung revision does not mail itself", async () => {
      await seedRecipient();
      const db = getFirestore();
      await seedBill("beleg-new", { kind: "beleg", storagePath: "invoices/beleg-new.pdf", referenceNumber: 611 });
      await db.doc("bills/beleg-new").update({
        supersedesBillRef: db.doc("bills/beleg-old"),
        aggregatedIntoBillRef: db.doc("bills/agg-rev"),
      });
      expect(await trySendEmail("beleg-new")).to.be.true;
      expect(resendSendStub.called).to.be.false;
      expect((await getBill("beleg-new")).emailSentAt).to.be.null;
    });

    it("trySendEmail: an un-aggregated replacement Beleg mails itself with the correction template", async () => {
      await seedRecipient();
      const db = getFirestore();
      await seedBill("beleg-old", { kind: "beleg", referenceNumber: 610 });
      await seedBill("beleg-new", { kind: "beleg", storagePath: "invoices/beleg-new.pdf", referenceNumber: 611 });
      await db.doc("bills/beleg-new").update({
        supersedesBillRef: db.doc("bills/beleg-old"),
        correctionReason: "Menge korrigiert",
      });
      expect(await trySendEmail("beleg-new")).to.be.true;
      expect(resendSendStub.calledOnce).to.be.true;
      const entity = sentEntity();
      expect(entity.template.id).to.equal("test-bill-correction");
      expectContractVariables(entity.template);
      expect(entity.template.variables.INVOICE_NUMBER).to.equal("BL-000061-1");
      expect(entity.template.variables.SUPERSEDED_INVOICE_NUMBER).to.equal("BL-000061");
      expect(entity.template.variables.DOCUMENT_KIND).to.equal("Beleg");
      expect(entity.template.variables.REASON).to.equal("Menge korrigiert");
      expect(entity.template.variables.CORRECTION_DETAILS).to.equal("");
      expect(entity.template.variables.PAYMENT_NOTE).to.include("nächste Sammelrechnung");
      expect(entity.attachments).to.have.length(1);
      expect(entity.attachments![0].filename).to.equal("Beleg-BL-000061-1.pdf");
    });

    it("trySendEmail: a CHF 0.00 corrected re-issue still sends the 'replaced' mail", async () => {
      await seedRecipient();
      const db = getFirestore();
      await seedBill("bill-old", { referenceNumber: 70 });
      await seedBill("bill-free-new", {
        storagePath: "invoices/free.pdf",
        referenceNumber: 71,
        amount: 0,
        paidVia: "free",
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "auto",
      });
      await db.doc("bills/bill-free-new").update({
        supersedesBillRef: db.doc("bills/bill-old"),
        correctionReason: "Interne Nutzung",
      });
      expect(await trySendEmail("bill-free-new")).to.be.true;
      expect(resendSendStub.calledOnce).to.be.true;
      expect(sentEntity().template.id, "correction, not the CHF 0 Beleg mail").to.equal(
        "test-bill-correction",
      );
      expect(sentEntity().template.variables.INVOICE_NUMBER).to.equal("RE-000007-1");
      expect(sentEntity().template.variables.AMOUNT).to.equal("0.00");
      expect(sentEntity().template.variables.PAYMENT_NOTE).to.equal(
        "Für diese Korrektur ist nichts zu bezahlen.",
      );
    });

    it("trySendEmail: a revision defers without taking the lock while a corrected Beleg PDF is missing", async () => {
      await seedRecipient();
      const db = getFirestore();
      await seedBill("agg-old", { referenceNumber: 500 });
      await seedBill("beleg-new", { kind: "beleg", referenceNumber: 611 }); // no storagePath yet
      await seedBill("agg-rev", {
        storagePath: "invoices/agg-rev.pdf",
        referenceNumber: 501,
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "auto",
      });
      await db.doc("bills/agg-rev").update({
        supersedesBillRef: db.doc("bills/agg-old"),
        correctedBillRefs: [db.doc("bills/beleg-new")],
        correctionReason: "x",
      });
      expect(await trySendEmail("agg-rev")).to.be.false;
      expect(resendSendStub.called).to.be.false;
      expect((await getBill("agg-rev")).emailSentAt).to.be.null;
    });

    it("trySendEmail: a Sammelrechnung revision attaches its corrected Belege and lists corrected + cancelled documents", async () => {
      await seedRecipient();
      await seedCheckout("co-2", { userId: "u-alice" });
      const db = getFirestore();
      await seedBill("agg-old", { referenceNumber: 500, checkoutIds: ["co-default", "co-2"] });
      // Corrected in this commit: the old Beleg is cancelled + replaced, the
      // replacement is re-pointed at the revision.
      await seedBill("beleg-old", { kind: "beleg", referenceNumber: 610 });
      await db.doc("bills/beleg-old").update({
        cancelledAt: Timestamp.now(),
        supersededByBillRef: db.doc("bills/beleg-new"),
        aggregatedIntoBillRef: db.doc("bills/agg-old"),
      });
      await seedBill("beleg-new", { kind: "beleg", referenceNumber: 611, storagePath: "invoices/beleg-new.pdf" });
      await db.doc("bills/beleg-new").update({
        supersedesBillRef: db.doc("bills/beleg-old"),
        aggregatedIntoBillRef: db.doc("bills/agg-rev"),
      });
      // Cancelled in this commit without a replacement: still points at the old aggregate.
      await seedBill("beleg-x", { kind: "beleg", referenceNumber: 620 });
      await db.doc("bills/beleg-x").update({
        cancelledAt: Timestamp.now(),
        aggregatedIntoBillRef: db.doc("bills/agg-old"),
      });
      await seedBill("agg-rev", {
        storagePath: "invoices/agg-rev.pdf",
        referenceNumber: 501,
        checkoutIds: ["co-default", "co-2"],
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "auto",
      });
      await db.doc("bills/agg-rev").update({
        supersedesBillRef: db.doc("bills/agg-old"),
        correctedBillRefs: [db.doc("bills/beleg-new")],
        correctionReason: "Zwei Belege korrigiert",
      });

      expect(await trySendEmail("agg-rev")).to.be.true;
      expect(resendSendStub.calledOnce).to.be.true;
      const entity = sentEntity();
      expect(entity.template.id).to.equal("test-bill-correction");
      expectContractVariables(entity.template);
      expect(entity.template.variables.DOCUMENT_KIND).to.equal("Sammelrechnung");
      expect(entity.template.variables.INVOICE_NUMBER).to.equal("RE-000050-1");
      expect(entity.template.variables.SUPERSEDED_INVOICE_NUMBER).to.equal("RE-000050");
      expect(entity.template.variables.CORRECTION_DETAILS).to.equal(
        "Korrigierte Belege: BL-000061-1 · Stornierte Belege: BL-000062",
      );
      // A payable Sammelrechnung revision ships a new QR slip.
      expect(entity.template.variables.PAYMENT_NOTE).to.include(
        "Einzahlungsschein zu RE-000050 ist ungültig",
      );
      expect(entity.attachments!.map((a) => a.filename)).to.deep.equal([
        "Sammelrechnung-RE-000050-1.pdf",
        "Beleg-BL-000061-1.pdf",
      ]);
      expect((await getBill("agg-rev")).emailSentAt).to.be.instanceOf(Timestamp);
    });

    it("trySendCancellationNotice: skips when the original was never mailed, has a replacement, or is not cancelled", async () => {
      await seedRecipient();
      const db = getFirestore();
      await seedBill("never-sent", { referenceNumber: 70 });
      await db.doc("bills/never-sent").update({ cancelledAt: Timestamp.now() });
      expect(await trySendCancellationNotice("never-sent")).to.be.true;
      await seedBill("replaced", { referenceNumber: 80, emailSentAt: Timestamp.now() });
      await db.doc("bills/replaced").update({
        cancelledAt: Timestamp.now(),
        supersededByBillRef: db.doc("bills/replaced-2"),
      });
      expect(await trySendCancellationNotice("replaced")).to.be.true;
      await seedBill("not-cancelled", { referenceNumber: 90, emailSentAt: Timestamp.now() });
      expect(await trySendCancellationNotice("not-cancelled")).to.be.false;
      expect(resendSendStub.called).to.be.false;
    });

    it("trySendCancellationNotice: sends the cancellation template once and takes the lock", async () => {
      await seedRecipient();
      const db = getFirestore();
      await seedBill("cancelled-sent", { referenceNumber: 70, amount: 42.5, emailSentAt: Timestamp.now() });
      await db.doc("bills/cancelled-sent").update({
        cancelledAt: Timestamp.now(),
        cancelledBy: "admin-1",
        cancellationReason: "Doppelt erfasst",
      });
      expect(await trySendCancellationNotice("cancelled-sent")).to.be.true;
      expect(resendSendStub.calledOnce).to.be.true;
      const entity = sentEntity();
      expect(entity.to).to.equal("alice@example.com");
      expect(entity.template.id).to.equal("test-bill-cancellation");
      expectContractVariables(entity.template);
      expect(entity.template.variables.INVOICE_NUMBER).to.equal("RE-000007");
      expect(entity.template.variables.DOCUMENT_KIND).to.equal("Rechnung");
      expect(entity.template.variables.REASON).to.equal("Doppelt erfasst");
      expect(entity.template.variables.AMOUNT).to.equal("42.50");
      expect(entity.template.variables.PAYMENT_NOTE).to.include("erstatten wir dir den Betrag");
      expect(entity.attachments ?? []).to.have.length(0);
      expect((await getBill("cancelled-sent")).cancellationNoticeSentAt).to.be.instanceOf(Timestamp);
      // Lock held: a second call sends nothing.
      expect(await trySendCancellationNotice("cancelled-sent")).to.be.false;
      expect(resendSendStub.calledOnce).to.be.true;
    });

    it("trySendCancellationNotice: mails the guest's e-mail when the checkout has no account holder (#651)", async () => {
      await seedCheckout("co-default", {
        userId: null,
        persons: [{ name: "Gast Gabi", email: "guest@example.com", userType: "erwachsen" }],
      });
      const db = getFirestore();
      await seedBill("cancelled-guest", { referenceNumber: 70, emailSentAt: Timestamp.now() });
      await db.doc("bills/cancelled-guest").update({
        cancelledAt: Timestamp.now(),
        cancellationReason: "Doppelt erfasst",
      });
      expect(await trySendCancellationNotice("cancelled-guest")).to.be.true;
      expect(resendSendStub.calledOnce).to.be.true;
      expect(sentEntity().to).to.equal("guest@example.com");
      expect((await getBill("cancelled-guest")).cancellationNoticeSentAt).to.be.instanceOf(Timestamp);
    });

    it("trySendCancellationNotice: releases the lock and logs when Resend fails", async () => {
      await seedRecipient();
      const db = getFirestore();
      await seedBill("cancelled-fail", { referenceNumber: 70, emailSentAt: Timestamp.now() });
      await db.doc("bills/cancelled-fail").update({
        cancelledAt: Timestamp.now(),
        cancellationReason: "x",
      });
      resendSendStub.resolves({ data: null, error: { message: "boom" } } as never);
      expect(await trySendCancellationNotice("cancelled-fail")).to.be.false;
      expect((await getBill("cancelled-fail")).cancellationNoticeSentAt).to.be.null;
      const ops = await db.collection("operations_log").where("operation", "==", "cancellation_notice").get();
      expect(ops.size).to.equal(1);
    });
  });

  // Issue #750: the checkout close can mint a bill already committed, so the
  // ack transition `onBillUpdate` watches never happens for it.
  describe("bills committed at creation (issue #750, non-emulator path)", () => {
    let savedEmulatorEnv: string | undefined;

    beforeEach(() => {
      savedEmulatorEnv = process.env.FUNCTIONS_EMULATOR;
      delete process.env.FUNCTIONS_EMULATOR;
    });

    afterEach(() => {
      if (savedEmulatorEnv === undefined) delete process.env.FUNCTIONS_EMULATOR;
      else process.env.FUNCTIONS_EMULATOR = savedEmulatorEnv;
    });

    async function seedAlice(): Promise<void> {
      await seedUser("u-bill-proc", { email: "alice@example.com", firstName: "Alice" });
    }

    it("isCommittedAtClose: only a close-committed checkout bill qualifies", async () => {
      const db = getFirestore();
      const base = await seedBill("b-pred", {});
      const acked = {
        ...base,
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "user" as const,
      };
      expect(isCommittedAtClose(base), "unconfirmed").to.equal(false);
      expect(isCommittedAtClose(acked), "user-acked at close").to.equal(true);
      for (const source of ["terminal", "online"] as const) {
        expect(
          isCommittedAtClose({ ...acked, paymentMethodConfirmationSource: source }),
          `confirmed by Wallee (${source})`,
        ).to.equal(true);
      }
      expect(isCommittedAtClose({ ...base, kind: "beleg" }), "Beleg at close").to.equal(true);
      expect(
        isCommittedAtClose({ ...base, kind: "beleg", aggregatedIntoBillRef: db.doc("bills/agg") }),
        "replacement Beleg already aggregated",
      ).to.equal(false);
      expect(
        isCommittedAtClose({ ...acked, paymentMethodConfirmationSource: "auto" }),
        "monthly-run Sammelrechnung (auto ack)",
      ).to.equal(false);
      expect(isCommittedAtClose({ ...acked, paidVia: "free" }), "CHF 0").to.equal(false);
      expect(
        isCommittedAtClose({ ...acked, supersedesBillRef: db.doc("bills/old") }),
        "corrected re-issue",
      ).to.equal(false);
      expect(
        isCommittedAtClose({
          ...acked,
          paymentMethodConfirmationSource: "auto",
          source: "membership-renewal",
        }),
        "renewal invoice, committed at issue (MEM-24)",
      ).to.equal(true);
      expect(
        isCommittedAtClose({ ...base, source: "membership-renewal" }),
        "legacy renewal invoice minted unconfirmed",
      ).to.equal(false);
    });

    it("a QR-Rechnung acked at close gets its PDF and exactly one mail", async () => {
      await seedAlice();
      await seedCheckout("co-default", { paymentMethod: "rechnung" });
      const bill = await seedBill("b-acked-at-close", {
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "user",
      });

      await handleBillCreated("b-acked-at-close", bill);
      // A redelivered trigger must not mail twice.
      await handleBillCreated("b-acked-at-close", await getBill("b-acked-at-close"));

      const after = await getBill("b-acked-at-close");
      expect(after.storagePath).to.be.a("string");
      expect(after.emailSentAt).to.be.instanceOf(Timestamp);
      expect(resendSendStub.calledOnce).to.equal(true);
      const [, entity] = resendSendStub.firstCall.args as [string, { template: { id: string } }];
      expect(entity.template.id).to.equal("test-bill-invoice-visit");
    });

    it("a Beleg minted at close gets its PDF and the Beleg mail", async () => {
      await seedAlice();
      await seedCheckout("co-default", { paymentMethod: "monthly" });
      const bill = await seedBill("b-beleg-at-close", { kind: "beleg" });

      await handleBillCreated("b-beleg-at-close", bill);

      const after = await getBill("b-beleg-at-close");
      expect(after.storagePath).to.be.a("string");
      expect(resendSendStub.calledOnce).to.equal(true);
      const [, entity] = resendSendStub.firstCall.args as [string, { template: { id: string } }];
      expect(entity.template.id).to.match(/^test-bill-beleg/);
    });

    it("an unconfirmed bill gets only its PDF", async () => {
      await seedAlice();
      await seedCheckout("co-default");
      const bill = await seedBill("b-unconfirmed", {});

      await handleBillCreated("b-unconfirmed", bill);

      expect((await getBill("b-unconfirmed")).storagePath).to.be.a("string");
      expect(resendSendStub.called).to.equal(false);
    });

    it("isFreeCheckoutBeleg: only a CHF 0 checkout original qualifies", async () => {
      const db = getFirestore();
      const free = await seedBill("b-free-pred", { amount: 0, paidVia: "free" });
      expect(isFreeCheckoutBeleg(free), "CHF 0 checkout").to.equal(true);
      expect(isFreeCheckoutBeleg({ ...free, paidVia: null }), "paid").to.equal(false);
      expect(
        isFreeCheckoutBeleg({ ...free, supersedesBillRef: db.doc("bills/old") }),
        "CHF 0 correction (mailed by the correction)",
      ).to.equal(false);
      expect(
        isFreeCheckoutBeleg({ ...free, source: "membership-renewal" }),
        "renewal invoice (its own letter)",
      ).to.equal(false);
    });

    it("a CHF 0 bill gets its PDF and exactly one free mail (BIL-26, #790)", async () => {
      await seedAlice();
      await seedCheckout("co-default");
      const bill = await seedBill("b-free", {
        amount: 0,
        paidVia: "free",
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "auto",
      });

      await handleBillCreated("b-free", bill);
      // A redelivered trigger must not mail twice.
      await handleBillCreated("b-free", await getBill("b-free"));

      const after = await getBill("b-free");
      expect(after.storagePath).to.be.a("string");
      expect(resendSendStub.calledOnce).to.equal(true);
      const [, entity] = resendSendStub.firstCall.args as [string, { template: { id: string } }];
      expect(entity.template.id).to.equal("test-bill-free-visit");
    });

    it("a renewal bill committed at issue gets its PDF and exactly one renewal letter", async () => {
      await seedAlice();
      await seedCheckout("co-default", { paymentMethod: "rechnung" });
      const bill = await seedBill("b-renewal", {
        source: "membership-renewal",
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "auto",
      });

      await handleBillCreated("b-renewal", bill);
      // A redelivered trigger must not mail twice.
      await handleBillCreated("b-renewal", await getBill("b-renewal"));

      const after = await getBill("b-renewal");
      expect(after.storagePath).to.be.a("string");
      expect(resendSendStub.calledOnce).to.equal(true);
      const [, entity] = resendSendStub.firstCall.args as [string, { template: { id: string } }];
      expect(entity.template.id).to.equal("test-membership-renewal");
    });

    it("the monthly run's auto-acked Sammelrechnung is not mailed from the create trigger", async () => {
      await seedAlice();
      await seedCheckout("co-default");
      const bill = await seedBill("b-monthly-run", {
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "auto",
      });

      await handleBillCreated("b-monthly-run", bill);

      expect(resendSendStub.called).to.equal(false);
    });

    it("a membership bought on a bill acked at close activates the membership", async () => {
      const db = getFirestore();
      await seedAlice();
      await db.collection("catalog").doc("cat-membership").set({
        code: "MEMBERSHIP",
        name: "Mitgliedschaft",
        workshops: ["diverses"],
        category: ["Mitgliedschaft"],
        active: true,
        userCanAdd: false,
        variants: [
          { id: "single", label: "Einzel", pricingModel: "direct", unitPrice: { default: 50 } },
        ],
      });
      await db
        .doc("config/catalog-references")
        .set({ membership: db.collection("catalog").doc("cat-membership") });
      await seedCheckout("co-default", { paymentMethod: "rechnung", usageType: "materialbezug" });
      await db.collection("checkouts").doc("co-default").collection("items").doc("m").set({
        workshop: "diverses",
        description: "Mitgliedschaft — Einzel",
        origin: "manual",
        catalogId: db.collection("catalog").doc("cat-membership"),
        variantId: "single",
        pricingModel: "direct",
        created: Timestamp.now(),
        quantity: 1,
        unitPrice: 50,
        totalPrice: 50,
      });
      const bill = await seedBill("b-membership-at-close", {
        amount: 50,
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "user",
      });

      await handleBillCreated("b-membership-at-close", bill);

      const user = (await db.doc("users/u-bill-proc").get()).data();
      expect(user?.activeMembership, "membership activated").to.exist;
    });

    it("handleBillUpdated still runs the side effects on the later ack (TWINT path)", async () => {
      await seedAlice();
      await seedCheckout("co-default", { paymentMethod: "raisenow" });
      const before = await seedBill("b-later-ack", {});
      const after = {
        ...before,
        paymentMethodConfirmationTime: Timestamp.now(),
        paymentMethodConfirmationSource: "user" as const,
      };
      await getFirestore().doc("bills/b-later-ack").update({
        paymentMethodConfirmationTime: after.paymentMethodConfirmationTime,
        paymentMethodConfirmationSource: "user",
      });

      await handleBillUpdated("b-later-ack", before, after);
      // An unrelated later update (e.g. the PDF lock) does nothing.
      await handleBillUpdated("b-later-ack", after, await getBill("b-later-ack"));

      expect(resendSendStub.calledOnce).to.equal(true);
      const [, entity] = resendSendStub.firstCall.args as [string, { template: { id: string } }];
      expect(entity.template.id).to.match(/^test-bill-receipt/);
    });
  });

});
