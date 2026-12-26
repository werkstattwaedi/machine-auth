// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { initializeApp, getApps } from "firebase-admin/app";
import { buildInvoicePdf } from "../../src/invoice/build_invoice_pdf";
import {
  TEST_PAYMENT_CONFIG,
  singleCheckoutInvoice,
  firmaCheckoutInvoice,
  multiCheckoutInvoice,
  checkoutWithTipInvoice,
  zeroItemsInvoice,
  longInvoice,
  paidInvoice,
  raisenowMethodInvoice,
  legacyQuittungInvoice,
  walleeTerminalInvoice,
  freeZeroAmountInvoice,
  registeredUserInvoice,
  membershipOnlyInvoice,
  badgeOnlyInvoice,
  freeBadgeInvoice,
  membershipMixedInvoice,
  membershipRenewalInvoice,
  volunteeringDiscountInvoice,
  internDiscountInvoice,
  perPersonUsageInvoice,
} from "./invoice_test_fixtures";

// pdf-parse needs firebase-admin initialized for Timestamp usage in fixtures
if (getApps().length === 0) {
  initializeApp({ projectId: "test-project" });
}

const pdfParse = require("pdf-parse");
const parsePdf = pdfParse as (
  buffer: Buffer,
) => Promise<{ text: string; numpages: number }>;

async function pdfText(data: Parameters<typeof buildInvoicePdf>[0]): Promise<string> {
  const buf = await buildInvoicePdf(data, TEST_PAYMENT_CONFIG);
  expect(buf).to.be.instanceOf(Buffer);
  expect(buf.length).to.be.greaterThan(0);
  const result = await parsePdf(buf);
  return result.text;
}

async function pdfParsed(
  data: Parameters<typeof buildInvoicePdf>[0],
): Promise<{ text: string; numpages: number }> {
  const buf = await buildInvoicePdf(data, TEST_PAYMENT_CONFIG);
  return parsePdf(buf);
}

/** All "Seite N / M" footer strings in render order. */
function footerLabels(text: string): string[] {
  return text.match(/Seite \d+ \/ \d+/g) ?? [];
}

describe("buildInvoicePdf — content", () => {
  it("single checkout: reference number, date, person, items, total", async () => {
    const text = await pdfText(singleCheckoutInvoice());
    // Hyphenated to match the app and the mail copy (issue #659).
    expect(text).to.include("Rechnung Self-Checkout");
    expect(text).to.not.include("Self Checkout");
    expect(text).to.include("Rechnungsnummer: RE-000001");
    // SCOR reference in QR bill section (space-separated per spec). The
    // payload is the stored referenceNumber (10 = bill 1, revision digit 0,
    // ADR-0042) zero-padded to 9 digits.
    expect(text).to.include("RF25 0000 0001 0");

    expect(text).to.include("15.06.2025");
    expect(text).to.include("14.06.2025 14:30");
    expect(text).to.include("Max Mustermann");
    expect(text).to.include("Stationäre Maschinen");
    expect(text).to.include("Sperrholz Birke 4mm");
    expect(text).to.include("Holzwerkstatt");
    expect(text).to.include("52.50");
    expect(text).to.include("keine MWST");
    // Sender address from payment config
    expect(text).to.include("Seestrasse 109");
    expect(text).to.include("8820 Wädenswil");
    // Itemized columns: unit, quantity, and unit price present
    expect(text).to.include("50.00");  // unit price for Stationäre Maschinen (50 CHF/h)
    expect(text).to.include("0.50");   // quantity (0.5 h)
    // Issue #269: replaced the verbose "Preise inkl. Material, exkl. MWST
    // (keine MWST)" line with the shorter "keine MWST" notice.
    expect(text).to.not.include("Preise inkl. Material");
    expect(text).to.not.include("exkl. MWST");
  });

  it("multi-checkout: multiple visit date headers", async () => {
    const text = await pdfText(multiCheckoutInvoice());
    expect(text).to.include("20.06.2025 10:00");
    expect(text).to.include("27.06.2025 14:00");
    expect(text).to.include("Holzwerkstatt");
    expect(text).to.include("Metallwerkstatt");
    expect(text).to.include("93.00");
  });

  it("firma user: billing address appears", async () => {
    const text = await pdfText(firmaCheckoutInvoice());
    expect(text).to.include("Muster AG");
    expect(text).to.include("Industriestrasse 42");
    expect(text).to.include("8001 Zürich");
  });

  // Issue #658 (revisits the #269 review): anonymous walk-ins (no
  // billingAddress) render a name-only recipient block above the title —
  // the name appears there AND in the Nutzungsgebühren table, but no
  // street/zip lines. zeroItemsInvoice is the explicit anonymous-walk-in
  // fixture; the other registered-user fixtures carry a billingAddress.
  it("anonymous walk-in: name-only recipient block, no address lines (#658)", async () => {
    const text = await pdfText(zeroItemsInvoice());
    const nameMatches = text.split("Erika Nur-Eintritt").length - 1;
    expect(
      nameMatches,
      "Erika should appear in the recipient block and in Nutzungsgebühren",
    ).to.equal(2);
    // No street block at the top — anonymous fixture has no billingAddress.
    expect(text).to.not.include("Industriestrasse");
  });

  it("registered user (singleCheckout): full address block present (#269)", async () => {
    const text = await pdfText(singleCheckoutInvoice());
    expect(text).to.include("Max Mustermann");
    expect(text).to.include("Lindenweg 12");
    expect(text).to.include("8820 Wädenswil");
  });

  it("with donation: Spende section present (issue #250)", async () => {
    const text = await pdfText(checkoutWithTipInvoice());
    // Per issue #250 the line label is now "Spende"; the field is still
    // named `tip` for back-compat with already-issued bills.
    expect(text).to.include("Spende");
    expect(text).to.include("5.00");
    expect(text).to.not.include("Trinkgeld");
  });

  it("without donation: Spende section absent", async () => {
    const text = await pdfText(singleCheckoutInvoice());
    expect(text).to.not.include("Spende");
    expect(text).to.not.include("Trinkgeld");
  });

  it("zero items: only entry fees shown", async () => {
    const text = await pdfText(zeroItemsInvoice());
    expect(text).to.include("Nutzungsgebühren");
    expect(text).to.include("Erika Nur-Eintritt");
    expect(text).to.include("15.00");
  });

  // Issue #605 (BIL-38): the waived usage fee shows on the person's own row,
  // named by their usage type — no separate entry-discount row (and never
  // the old "Eintritt" wording, #583).
  it("waived usage fee: the person's row names the usage type, no discount row (#605)", async () => {
    const text = await pdfText(volunteeringDiscountInvoice());
    expect(text).to.include("Vera Freiwillig (Erwachsen) · Freiwilligengruppe");
    expect(text).to.not.include("Nutzungsgebühr wird nicht verrechnet");
    expect(text).to.not.include(": Eintritt ");
    // The machine waiver row still follows the visit's type.
    expect(text).to.include("Freiwilligengruppe: keine Maschinengebühren");
  });

  it("per-person usage types: each row shows that person's net fee (#605)", async () => {
    const text = await pdfText(perPersonUsageInvoice());
    expect(text).to.include("Paula Begleitung (Erwachsen) · Begleitung / nur Materialbezug");
    // Regular rows carry no usage-type suffix.
    expect(text).to.include("Kim Begleitung (Kind (u. 18))");
    expect(text).to.not.include("Kim Begleitung (Kind (u. 18)) ·");
    expect(text).to.include("7.50");
    expect(text).to.not.include("15.00");
    expect(text).to.not.include("Ermässigung");
  });

  // Issue #685: services (Keramik-Brennen) share the material bucket; the
  // waiver line names what the workshop actually holds.
  it("material waiver wording follows material vs. service items (#685)", async () => {
    const materialOnly = await pdfText(internDiscountInvoice());
    expect(materialOnly).to.include("kein Materialbezug verrechnet");

    const withService = internDiscountInvoice();
    withService.checkouts[0].items[1] = {
      ...withService.checkouts[0].items[1],
      description: "Brennen",
      type: "service",
      pricingModel: "direct",
    };
    const serviceOnly = await pdfText(withService);
    expect(serviceOnly).to.include("keine Dienstleistungen verrechnet");
    expect(serviceOnly).to.not.include("kein Materialbezug");
  });

  it("long invoice: all pricing models present", async () => {
    const text = await pdfText(longInvoice());
    // All three workshops
    expect(text).to.include("Holzwerkstatt");
    expect(text).to.include("Metallwerkstatt");
    expect(text).to.include("Makerspace");
    // Three visit dates
    expect(text).to.include("01.08.2025 08:30");
    expect(text).to.include("08.08.2025 13:00");
    expect(text).to.include("12.08.2025 10:00");
    // Grand total
    expect(text).to.include("747.80");
    // SLA row renders the two input axes inline in the description instead
    // of the misleading quantity × unitPrice columns (see build_invoice_pdf
    // SLA special-case).
    // The stored "layers" unit identifier prints as the German "Layer"
    // (same word as the app's position table, issue #659) — mapped at
    // render time so already-stored items get the label too.
    expect(text).to.include("SLA Resin (Tough) (50 ml · 1000 Layer)");
    expect(text).to.not.include("layers");
    // Payment terms (unpaid)
    expect(text).to.include("Zahlbar innert 30 Tagen");
  });

  // Issue #237: zero-amount bills ("Interne Nutzung") are recorded for the
  // books but have no payable balance. The PDF must keep a record of the
  // visit, replace the QR-bill section with a "Keine Zahlung erforderlich"
  // notice, and not include the QR-bill payment slip (Empfangsschein /
  // Zahlteil from swissqrbill).
  it("free zero-amount invoice: no QR bill, shows 'Keine Zahlung erforderlich' (#237)", async () => {
    const text = await pdfText(freeZeroAmountInvoice());
    expect(text).to.include("Keine Zahlung erforderlich");
    expect(text).to.include("CHF 0.00");
    // QR-bill payment slip must NOT be rendered.
    expect(text).to.not.include("Empfangsschein");
    expect(text).to.not.include("Zahlteil");
    // Regular "Zahlbar innert 30 Tagen" terms also gone — nothing to pay.
    expect(text).to.not.include("Zahlbar innert 30 Tagen");
    // Should NOT show the "Bezahlt via …" notice — that's for an
    // explicitly-paid bill, not a free one.
    expect(text).to.not.include("bereits beglichen");
  });

  // Issue #269: even when the entry fee is 0 (e.g. interne Nutzung,
  // materialbezug) the Nutzungsgebühren table must still list the person
  // so the bill recipient is identifiable.
  it("zero entry fee: Nutzungsgebühren table still lists the person (#269)", async () => {
    const text = await pdfText(freeZeroAmountInvoice());
    expect(text).to.include("Nutzungsgebühren");
    expect(text).to.include("Ines Intern");
    expect(text).to.include("Erwachsen");
  });

  // Issue #269: a registered (logged-in) non-firma user with a stored
  // billingAddress gets a full address block where their name used to be.
  it("registered user with address: renders full postal address block (#269)", async () => {
    const text = await pdfText(registeredUserInvoice());
    // Person name is the first line of the recipient block.
    expect(text).to.include("Mike Schneider");
    // Street + zip/city present from user-doc billingAddress.
    expect(text).to.include("Bahnhofstrasse 7");
    expect(text).to.include("8820 Wädenswil");
  });

  // Issue #269 review: logged-in user's name+address must pre-fill the QR
  // bill's "Zahlbar durch" section. Anonymous walk-ins keep the empty
  // handwriting box (no debtor field on the Swiss QR bill).
  it("registered user: QR bill debtor (Zahlbar durch) is pre-filled (#269)", async () => {
    const text = await pdfText(registeredUserInvoice());
    // Street appears in BOTH the recipient block AND the QR debtor section.
    // Two occurrences proves the debtor was populated (recipient block
    // alone would give exactly one).
    const streetMatches = text.split("Bahnhofstrasse 7").length - 1;
    expect(
      streetMatches,
      "Bahnhofstrasse 7 must appear in both the recipient block and the QR debtor",
    ).to.be.greaterThan(1);
  });

  it("anonymous walk-in: QR bill debtor is omitted (empty Zahlbar durch box) (#269)", async () => {
    // zeroItemsInvoice has no billingAddress and no paidAt → unpaid branch
    // renders the QR bill. The debtor field must NOT be set so the printed
    // QR bill leaves the "Zahlbar durch" box empty for handwriting.
    const text = await pdfText(zeroItemsInvoice());
    // Erika appears in the recipient block (#658) and in the
    // Nutzungsgebühren table — exactly twice. If we accidentally populated
    // the debtor with the recipientName, she'd show up a third time.
    const nameMatches = text.split("Erika Nur-Eintritt").length - 1;
    expect(
      nameMatches,
      "Erika should appear in the recipient block and Nutzungsgebühren only, not as QR debtor",
    ).to.equal(2);
  });

  it("paid invoice: no QR bill, shows payment confirmation", async () => {
    const text = await pdfText(paidInvoice());
    expect(text).to.include("Bezahlt via TWINT am 16.06.2025");
    expect(text).to.include("bereits beglichen");
    // Should NOT contain payment slip elements
    expect(text).to.not.include("Empfangsschein");
    expect(text).to.not.include("Zahlteil");
  });

  it("unpaid invoice: shows payment terms", async () => {
    const text = await pdfText(singleCheckoutInvoice());
    expect(text).to.include("Zahlbar innert 30 Tagen");
  });

  // Issue #426 / #763: a TWINT-method self-checkout asks for no payment —
  // TWINT sends the receipt, our document is a Beleg. The PDF must (a) title
  // itself "Beleg Self-Checkout" with a BL- number, (b) state the TWINT
  // payment method, and (c) omit the QR payment slip so nobody pays twice.
  // It must NOT claim "Bezahlt am …" — we have no bank-side confirmation.
  it("TWINT-method invoice: 'Beleg' title, BL- number, TWINT notice, no QR slip (#763)", async () => {
    const text = await pdfText(raisenowMethodInvoice());
    expect(text).to.include("Beleg Self-Checkout");
    expect(text).to.not.include("Rechnung Self-Checkout");
    expect(text).to.include("Belegnummer: BL-000010");
    // States the payment method.
    expect(text).to.include("Zahlweise: TWINT");
    // No QR payment slip and no "pay within 30 days" terms.
    expect(text).to.not.include("Empfangsschein");
    expect(text).to.not.include("Zahlteil");
    expect(text).to.not.include("Zahlbar innert 30 Tagen");
    // Must not falsely claim a confirmed payment — no bank confirmation.
    expect(text).to.not.include("Bezahlt via TWINT am");
    expect(text).to.not.include("bereits beglichen");
    // Nor that it goes on the Sammelrechnung.
    expect(text).to.not.include("Sammelrechnung");
  });

  it("TWINT bill issued before #763 stays a Quittung with its RE- number (BIL-46)", async () => {
    const text = await pdfText(legacyQuittungInvoice());
    expect(text).to.include("Quittung Self-Checkout");
    expect(text).to.include("Rechnungsnummer: RE-000010");
    expect(text).to.include("Zahlweise: TWINT");
    expect(text).to.not.include("Zahlteil");
  });

  it("Wallee terminal payment is a Quittung with its RE- number and the terminal receipt", async () => {
    const text = await pdfText(walleeTerminalInvoice());
    expect(text).to.include("Quittung Self-Checkout");
    expect(text).to.include("Rechnungsnummer: RE-000014");
    expect(text).to.include("Bezahlt mit Visa am 16.06.2025");
    expect(text).to.include("XXXXXXXXXXXX1234");
    expect(text).to.not.include("Zahlteil");
  });

  it("Wallee terminal receipt gets its own numbered last page, without Übertrag", async () => {
    const { text, numpages } = await pdfParsed(walleeTerminalInvoice());
    expect(numpages).to.equal(2);
    expect(footerLabels(text)).to.deep.equal(["Seite 1 / 2", "Seite 2 / 2"]);
    expect(text).to.not.include("Übertrag");
    // The receipt follows the paid notice, on the page after it.
    const [page1, page2] = text.split("Seite 1 / 2");
    expect(page1).to.include("Bezahlt mit Visa");
    expect(page1).to.not.include("Zahlungsbeleg Terminal");
    expect(page2).to.include("Zahlungsbeleg Terminal");
  });

  it("Wallee terminal payment without a known brand names the terminal", async () => {
    const data = walleeTerminalInvoice();
    data.terminalPaymentBrand = null;
    const text = await pdfText(data);
    expect(text).to.include("Am Zahlterminal bezahlt am 16.06.2025");
  });

  it("an online payment names what was paid with, and never the terminal (ADR-0056)", async () => {
    const data = walleeTerminalInvoice();
    data.paymentMethod = "wallee_web";
    data.paidVia = "wallee_web";
    data.terminalReceiptText = null;
    const branded = await pdfText({
      ...data,
      terminalPaymentBrand: "TWINT",
      onlinePaymentReference: 649616974,
    });
    expect(branded).to.include("649616974");
    expect(branded).to.include("Quittung Self-Checkout");
    expect(branded).to.include("Bezahlt mit TWINT am 16.06.2025");
    expect(branded).to.not.include("Zahlteil");
    const unbranded = await pdfText({ ...data, terminalPaymentBrand: null });
    expect(unbranded).to.include("Online bezahlt am 16.06.2025");
    expect(unbranded.toLowerCase()).to.not.include("terminal");
  });

  it("CHF 0 bill is a Beleg with a BL- number (#780)", async () => {
    const text = await pdfText(freeZeroAmountInvoice());
    expect(text).to.include("Beleg Self-Checkout");
    expect(text).to.include("Belegnummer: BL-");
    expect(text).to.include("Keine Zahlung erforderlich");
  });

  it("every Sammelrechnung is titled with its month, one visit too", async () => {
    const one = singleCheckoutInvoice();
    one.document = "sammelrechnung";
    const text = await pdfText(one);
    expect(text).to.include("Sammelrechnung — ");
    expect(text).to.not.include("Rechnung Self-Checkout");
  });

  // Issue #323: a membership-renewal bill (source "membership-renewal") is
  // not a workshop visit — the PDF titles itself after the Mitgliederbeitrag,
  // replaces the "Besuch vom …" header with a short renewal letter, signs
  // off from the Vorstand, and stays a payable QR-bill with 30-day terms.
  it("membership renewal: Mitgliederbeitrag title, letter, sign-off, QR slip", async () => {
    const text = await pdfText(membershipRenewalInvoice());
    expect(text).to.include("Rechnung Mitgliederbeitrag");
    expect(text).to.include("Rechnungsnummer: RE-000052");
    // Renewal letter intro instead of the visit header.
    expect(text).to.include("Schon wieder ist ein Jahr vorbei");
    expect(text).to.not.include("Besuch vom");
    expect(text).to.not.include("Rechnung Self-Checkout");
    // The line item carries the concrete new expiry.
    expect(text).to.include("Verlängerung bis 20.05.2027");
    // Still a payable invoice: 30-day terms + Swiss QR slip.
    expect(text).to.include("Zahlbar innert 30 Tagen");
    expect(text).to.include("Empfangsschein");
    expect(text).to.include("Zahlteil");
    // Vorstand sign-off.
    expect(text).to.include("Beste Grüsse");
    expect(text).to.include("Der Vorstand Offene Werkstatt Wädenswil");
  });

  it("QR bill: creditor info present", async () => {
    const text = await pdfText(singleCheckoutInvoice());
    expect(text).to.include("Offene Werkstatt Wädenswil");
    // IBAN appears in QR bill payment part
    expect(text).to.include("CH93 0076 2011 6238 5295 7");
  });

  // Issue #262: a membership-only bill renders a dedicated "Mitgliedschaft"
  // heading and no "Diverses" workshop group.
  it("membership-only: Mitgliedschaft heading present, no Diverses group", async () => {
    const text = await pdfText(membershipOnlyInvoice());
    expect(text).to.include("Mitgliedschaft");
    expect(text).to.include("Mitgliedschaft — Einzel");
    expect(text).to.include("80.00");
    // The legacy "diverses" workshop heading must NOT appear — that was the
    // confusing rendering Marco reported.
    expect(text).to.not.include("Diverses");
    expect(text).to.not.include("diverses");
  });

  // Issue #660: a membership or badge bought at the kiosk is no visit.
  describe("date header by checkout kind (#660)", () => {
    it("membership-only: no date header — the Mitgliedschaft block follows directly", async () => {
      const text = await pdfText(membershipOnlyInvoice());
      expect(text).to.not.include("Besuch vom");
      expect(text).to.not.include("Einkauf vom");
    });

    it("badge-only: Einkauf vom …", async () => {
      const text = await pdfText(badgeOnlyInvoice());
      expect(text).to.include("Einkauf vom");
      expect(text).to.not.include("Besuch vom");
    });

    it("membership bought during a visit still reads as the visit", async () => {
      const text = await pdfText(membershipMixedInvoice());
      expect(text).to.include("Besuch vom");
    });

    it("a free badge has nothing to pay for this purchase, not this visit", async () => {
      const text = await pdfText(freeBadgeInvoice());
      expect(text).to.include("Für diesen Einkauf ist nichts zu bezahlen");
      expect(text).to.not.include("Besuch vom");
    });

    it("a free intern visit keeps the visit wording", async () => {
      const text = await pdfText(freeZeroAmountInvoice());
      expect(text).to.include("Für diesen Besuch ist nichts zu bezahlen");
    });
  });

  // Issue #262/#263 (PR #347 review): a membership-only bill (membership item,
  // no other items, entryFees 0) omits the Nutzungsgebühren block entirely,
  // mirroring the checkout summary's `membershipOnly` view. The membership SKU
  // is not a workshop visit, so the zero-fee Nutzungsgebühren line read as noise.
  it("membership-only: Nutzungsgebühren block is omitted", async () => {
    const text = await pdfText(membershipOnlyInvoice());
    expect(text).to.not.include("Nutzungsgebühren");
    // The membership block itself must still be there (we only dropped the
    // entry-fees block, not the whole section).
    expect(text).to.include("Mitgliedschaft — Einzel");
  });

  // Issue #269 carve-out (must survive the #262/#263 membership-only change):
  // a NON-membership zero-fee bill (interne Nutzung, materialbezug without a
  // membership) must STILL render Nutzungsgebühren so the recipient is
  // identifiable. freeZeroAmountInvoice is interne Nutzung — entryFees 0, no
  // items, no membership SKU. If a future change broadens the membership-only
  // suppression to all zero-fee bills, this locks in the regression.
  it("non-membership zero-fee bill: Nutzungsgebühren still rendered (#269)", async () => {
    const text = await pdfText(freeZeroAmountInvoice());
    expect(text).to.include("Nutzungsgebühren");
    expect(text).to.include("Ines Intern");
  });

  // Issue #263: a mixed bill keeps membership in its own block and the
  // workshop material under the workshop group — membership never bleeds
  // into a Diverses heading.
  it("membership + workshop items: separate Mitgliedschaft + workshop groups, no Diverses", async () => {
    const text = await pdfText(membershipMixedInvoice());
    expect(text).to.include("Mitgliedschaft");
    expect(text).to.include("Mitgliedschaft — Einzel");
    expect(text).to.include("Holzwerkstatt");
    expect(text).to.include("Sperrholz Birke 4mm");
    expect(text).to.not.include("Diverses");
    expect(text).to.not.include("diverses");
  });
});

// Issue #464: two coupled layout bugs, both rooted in the page-break math.
//
//   1. `ensureSpace` used to reserve the full Swiss QR-bill height (297.6pt)
//      at the bottom of EVERY content page, so content broke to a new page
//      with three quarters of the first page still blank — and on no-QR
//      invoices (paid / TWINT) the trailing notice was bumped to a blank
//      page 2 it never needed.
//   2. swissqrbill's attachTo dropped the slip onto the LAST content page
//      when it fit, so the QR bill inherited that page's `Seite N/N` footer.
//
// The fix: drop the QR reservation from the page-break math (content uses the
// full page) and force `doc.addPage()` before `qrBill.attachTo()` so the slip
// always gets its own footer-less final page. These assertions fail on the
// unfixed code (single = 1 page with QR sharing it; paid = 2 pages).
describe("buildInvoicePdf — page breaks & QR-bill placement (#464)", () => {
  it("unpaid invoice: content on its own page, QR bill alone on a footer-less last page", async () => {
    const { text, numpages } = await pdfParsed(singleCheckoutInvoice());
    // One content page + one dedicated QR page. On the unfixed code this was
    // a single page with the QR slip crammed onto the content page.
    expect(numpages).to.equal(2);
    // The QR payment slip is rendered (markers from swissqrbill).
    expect(text).to.include("Empfangsschein");
    expect(text).to.include("Zahlteil");
    // Exactly one footer, on the single content page — the QR page carries no
    // `Seite N/N`. Total page count in the footer is the CONTENT count (1),
    // not content+QR (2): the QR page is excluded from numbering.
    expect(footerLabels(text)).to.deep.equal(["Seite 1 / 1"]);
    expect(text).to.not.include("Seite 2");
  });

  it("paid invoice (no QR): trailing notice stays on page 1, no premature break", async () => {
    const { text, numpages } = await pdfParsed(paidInvoice());
    // Regression for the blank `paid-twint` page 2: the "Bezahlt via TWINT"
    // notice used to be bumped onto its own otherwise-empty page.
    expect(numpages).to.equal(1);
    expect(text).to.include("Bezahlt via TWINT");
    expect(footerLabels(text)).to.deep.equal(["Seite 1 / 1"]);
  });

  it("long invoice: content paginates naturally, QR bill alone on the final footer-less page", async () => {
    const { text, numpages } = await pdfParsed(longInvoice());
    // Two content pages + one dedicated QR page.
    expect(numpages).to.equal(3);
    expect(text).to.include("Empfangsschein");
    // Footers number only the two content pages; the QR page (page 3) has no
    // footer, so there is no "Seite 3" and the total reads "/ 2".
    expect(footerLabels(text)).to.deep.equal(["Seite 1 / 2", "Seite 2 / 2"]);
    expect(text).to.not.include("Seite 3");
  });
});

// Guards against regression where fixtures use `new Date(Y, M, D, h, m)`, which
// depends on the runner's local timezone. CI runs in UTC and dev machines in
// Europe/Zurich — a TZ-dependent fixture means `formatWorkshopDateTime` asserts
// pass locally but fail in CI (the bug that broke PR #133). Fixtures must pin
// each date to a concrete UTC instant.
describe("invoice fixtures — timezone independence", () => {
  it("single checkout fixture pins the visit date to a UTC instant", () => {
    // 14.06.2025 14:30 Europe/Zurich = CEST (UTC+2) = 12:30 UTC
    expect(singleCheckoutInvoice().checkouts[0].date.toISOString())
      .to.equal("2025-06-14T12:30:00.000Z");
  });

  it("long invoice fixture pins the first visit date to a UTC instant", () => {
    // 01.08.2025 08:30 Europe/Zurich = CEST (UTC+2) = 06:30 UTC
    expect(longInvoice().checkouts[0].date.toISOString())
      .to.equal("2025-08-01T06:30:00.000Z");
  });
});
