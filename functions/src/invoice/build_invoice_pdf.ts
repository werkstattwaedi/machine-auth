// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import PDFDocument from "pdfkit";
import { SwissQRBill } from "swissqrbill/pdf";
import { resolve } from "node:path";
import { formatWorkshopDateTime } from "../util/workshop_timezone";
import { formatBillReference } from "./types";
import type { InvoiceData, InvoiceCheckout, PaymentConfig } from "./types";
import type { PricingModel } from "../types/firestore_entities";
import { generateScorReference } from "./scor_reference";
import {
  classifyBillKind,
  classifyCheckoutKind,
  isPurchaseOnly,
  partitionMembership,
  usageDiscount,
  isMachineItem,
  materialSectionLabels,
  USAGE_DISCOUNT_LABELS,
  USAGE_TYPE_LABELS,
  BILL_DOCUMENT_INFO,
  PAYMENT_METHOD_INFO,
  type CheckoutKind,
  type PaidVia,
  type UsageType,
} from "@oww/shared";

const LOGO_PATH = resolve(__dirname, "../../../assets/logo_oww.png");

const MARGIN_LEFT = 60;
const MARGIN_RIGHT = 60;
const PAGE_WIDTH = 595.28; // A4
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_LEFT - MARGIN_RIGHT;
const INDENT = 10;

// Column layout: Description | Unit | Qty | Price/Unit | Total
const COL_TOTAL_W = 60;
const COL_PRICE_W = 60;
const COL_QTY_W = 35;
const COL_UNIT_W = 30;
const COL_DESC_W = CONTENT_WIDTH - COL_UNIT_W - COL_QTY_W - COL_PRICE_W - COL_TOTAL_W;

const COL_UNIT_X = MARGIN_LEFT + COL_DESC_W;
const COL_QTY_X = COL_UNIT_X + COL_UNIT_W;
const COL_PRICE_X = COL_QTY_X + COL_QTY_W;
const COL_TOTAL_X = COL_PRICE_X + COL_PRICE_W;

const PAGE_HEIGHT = 841.89; // A4
// Content flows down the full page; only the footer band at the bottom is
// reserved (the footer sits at PAGE_HEIGHT - 40, see addPageFooters). We do
// NOT reserve the Swiss QR-bill height here — the QR slip always gets its own
// dedicated final page (see qrBill.attachTo below), so reserving its 297.6pt
// on every content page only caused premature page breaks (issue #464).
const USABLE_HEIGHT = PAGE_HEIGHT - 50; // footer band reserve

const LOGO_WIDTH = 160;

/** Map pricing model to base unit abbreviation */
const UNIT_LABELS: Record<string, string> = {
  time: "h",
  area: "m²",
  length: "m",
  count: "Stk.",
  weight: "kg",
  direct: "",
  sla: "l",
};

const PAID_VIA_LABELS: Record<PaidVia, string> = {
  raisenow: " via TWINT",
  ebanking: " via E-Banking",
  free: "",
  wallee_terminal: "",
  wallee_web: "",
};

/**
 * The paid notice's heading. A Wallee payment names what the person paid
 * with ("Bezahlt mit Visa"), as Wallee reports it; "Karte/TWINT" would leave
 * them guessing which.
 */
function paidHeading(data: InvoiceData, paidDate: string): string {
  if (data.paidVia === "wallee_terminal" || data.paidVia === "wallee_web") {
    if (data.terminalPaymentBrand) {
      return `Bezahlt mit ${data.terminalPaymentBrand} am ${paidDate}`;
    }
    return data.paidVia === "wallee_web"
      ? `Online bezahlt am ${paidDate}`
      : `Am Zahlterminal bezahlt am ${paidDate}`;
  }
  const viaLabel = data.paidVia ? PAID_VIA_LABELS[data.paidVia] ?? "" : "";
  return `Bezahlt${viaLabel} am ${paidDate}`;
}

/** Entry fee labels per user type */
const USER_TYPE_LABELS: Record<string, string> = {
  erwachsen: "Erwachsen",
  kind: "Kind (u. 18)",
  firma: "Firma",
};

function formatAmount(amount: number): string {
  return amount.toFixed(2);
}

function formatQty(qty: number): string {
  return qty === Math.floor(qty) ? String(qty) : qty.toFixed(2);
}

function unitLabel(pricingModel?: PricingModel | null): string {
  if (!pricingModel) return "";
  return UNIT_LABELS[pricingModel] ?? "";
}

// Stored `formInputs[].unit` strings are identifiers written by the client
// (`pricing-calc.ts`: "ml", "layers"), not display copy. Mapped here at
// render time — rather than changing what the client stores — so bills
// already in Firestore (and re-rendered corrections of them) print the
// same German label as the app's position table ("Layer", issue #659).
const FORM_INPUT_UNIT_LABELS: Record<string, string> = {
  layers: "Layer",
};

function formInputUnitLabel(unit: string): string {
  return FORM_INPUT_UNIT_LABELS[unit] ?? unit;
}

function formatDate(date: Date): string {
  return formatWorkshopDateTime(date, "dd.MM.yyyy HH:mm");
}

function formatDateOnly(date: Date): string {
  return formatWorkshopDateTime(date, "dd.MM.yyyy");
}

function ensureSpace(doc: PDFKit.PDFDocument, y: number, needed: number): number {
  if (y + needed > USABLE_HEIGHT) {
    doc.addPage();
    return 60;
  }
  return y;
}

/**
 * Build an invoice PDF as a Buffer.
 */
export async function buildInvoicePdf(
  data: InvoiceData,
  payment: PaymentConfig
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];

    const doc = new PDFDocument({
      autoFirstPage: false,
      bufferPages: true,
      size: "A4",
      margins: { top: 60, bottom: 20, left: MARGIN_LEFT, right: MARGIN_RIGHT },
    });

    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.addPage();
    let y = 60;

    // --- Logo (right-aligned) + sender address ---
    // Logo PNG has ~5% left padding; offset text to visually align with logo content
    const logoX = PAGE_WIDTH - MARGIN_RIGHT - LOGO_WIDTH;
    const logoTextInset = Math.round(LOGO_WIDTH * 0.05);
    try {
      doc.image(LOGO_PATH, logoX, y, { width: LOGO_WIDTH });
    } catch {
      // Logo missing in test environment — skip
    }
    y += 45;
    doc.fontSize(8).font("Helvetica");
    const senderLines = [
      payment.recipientName,
      payment.recipientStreet,
      `${payment.recipientPostalCode} ${payment.recipientCity}`,
    ];
    for (const line of senderLines) {
      doc.text(line, logoX + logoTextInset, y, { width: LOGO_WIDTH - logoTextInset, align: "left" });
      y += 10;
    }
    y += 16;

    // --- Recipient address (left-aligned) ---
    // Standard Swiss invoice convention: full postal address block. For
    // firma the company line identifies the recipient and stands alone;
    // otherwise the account holder's / check-in name comes first, followed
    // by street and zip/city when an address is known (issue #269). A
    // guest without an address still gets the name line (issue #658 —
    // revisits the #269 review, which dropped the block entirely for
    // anonymous walk-ins): a bill must name who it is addressed to, and
    // the Nutzungsgebühren table alone was never rendered for badge or
    // membership purchases.
    y = ensureSpace(doc, y, 60);
    doc.fontSize(10).font("Helvetica");
    const recipientAddress = data.billingAddress;
    doc.text(recipientAddress?.company || data.recipientName, MARGIN_LEFT, y);
    y += 14;
    if (recipientAddress) {
      doc.text(recipientAddress.street, MARGIN_LEFT, y);
      y += 14;
      doc.text(`${recipientAddress.zip} ${recipientAddress.city}`, MARGIN_LEFT, y);
      y += 14;
    }
    y += 24;

    // --- Title ---
    // The document (ADR-0052) names itself: a Beleg asks for no payment —
    // it rides on the Sammelrechnung (issue #245), was paid during the
    // checkout (TWINT, #763) or totals CHF 0 (#780); a Quittung is a TWINT
    // bill issued before #763. A Sammelrechnung appends the earliest
    // checkout's month so the customer reads "Sammelrechnung — Mai 2026".
    //
    // Catch-up runs (a stale prior-month Beleg swept into a later
    // month's aggregation — see monthly_bill_run.ts self-heal docs)
    // produce a multi-month invoice. The title shows the earliest
    // visit's month, which is honest but understates the range. Acceptable
    // because: (a) the per-checkout sections inside the PDF list the real
    // dates; (b) catch-up runs only happen after a cron failure, which
    // is rare enough not to justify a "Mai–Juni 2026" label.
    const documentInfo = BILL_DOCUMENT_INFO[data.document];
    // Paid during the checkout (issue #426 — TWINT via RaiseNow): no QR
    // slip further down, and we deliberately do NOT claim "Bezahlt am …"
    // since there is no bank-side confirmation yet.
    const paidMethodInfo =
      data.paymentMethod && PAYMENT_METHOD_INFO[data.paymentMethod].paidDuringCheckout
        ? PAYMENT_METHOD_INFO[data.paymentMethod]
        : null;
    // Membership renewal (issue #323): the bill was minted by the
    // renewalInvoicer cron, not a workshop visit — title it after the
    // Mitgliederbeitrag and (below) swap the visit header for a short
    // letter from the Vorstand.
    const isRenewal = documentInfo.payable && data.source === "membership-renewal";
    let title: string;
    if (data.document === "sammelrechnung") {
      const earliest = data.checkouts.reduce(
        (a, b) => (a.date.getTime() < b.date.getTime() ? a : b),
      );
      title = `Sammelrechnung — ${formatWorkshopDateTime(earliest.date, "MMMM yyyy")}`;
    } else if (isRenewal) {
      title = "Rechnung Mitgliederbeitrag";
    } else {
      title = `${documentInfo.label} Self-Checkout`;
    }
    y = ensureSpace(doc, y, 40);
    doc.fontSize(16).font("Helvetica-Bold");
    doc.text(title, MARGIN_LEFT, y);
    y += 22;
    doc.fontSize(10).font("Helvetica");
    doc.text(
      `${documentInfo.numberLabel}: ${formatBillReference(data)}`,
      MARGIN_LEFT,
      y,
    );
    y += 14;
    doc.text(`Datum: ${formatDateOnly(data.invoiceDate)}`, MARGIN_LEFT, y);
    y += 28;

    // Corrected re-issue (ADR-0042): say what this document replaces and
    // why, right under the date so it cannot be missed. The superseded
    // document keeps its printed number; only the suffix tells them apart.
    if (data.supersedes) {
      // A correction keeps its document (BIL-17), so it replaces one of its kind.
      const lead = {
        beleg: "Dieser Beleg ersetzt den Beleg",
        quittung: "Diese Quittung ersetzt die Quittung",
        sammelrechnung: "Diese Sammelrechnung ersetzt die Sammelrechnung",
        rechnung: "Diese Rechnung ersetzt die Rechnung",
      }[data.document];
      const notice =
        `${lead} ${data.supersedes.reference} vom ` +
        `${formatDateOnly(data.supersedes.date)}. Grund: ${data.supersedes.reason}`;
      doc.fontSize(10).font("Helvetica-Bold");
      const noticeHeight = doc.heightOfString(notice, { width: CONTENT_WIDTH });
      y = ensureSpace(doc, y, noticeHeight + 14);
      doc.text(notice, MARGIN_LEFT, y, { width: CONTENT_WIDTH });
      doc.font("Helvetica");
      y += noticeHeight + 14;
    }


    // Renewal letter intro (issue #323). Kept short — the renewal email
    // carries the full Vorstand letter; the invoice states what the
    // payment buys.
    if (isRenewal) {
      const intro =
        "Schon wieder ist ein Jahr vorbei! Mit dieser Rechnung verlängerst du " +
        "deine Mitgliedschaft beim Verein Offene Werkstatt Wädenswil um ein " +
        "weiteres Jahr. Als Mitglied profitierst du weiterhin von " +
        "vergünstigten Preisen bei der Nutzung der Maschinen.";
      doc.fontSize(10).font("Helvetica");
      const introHeight = doc.heightOfString(intro, { width: CONTENT_WIDTH });
      y = ensureSpace(doc, y, introHeight + 14);
      doc.text(intro, MARGIN_LEFT, y, { width: CONTENT_WIDTH });
      y += introHeight + 14;
    }

    // --- Per-checkout sections ---
    for (const checkout of data.checkouts) {
      y = renderCheckoutSection(doc, y, checkout, data);
    }

    // --- Grand Total ---
    y = ensureSpace(doc, y, 50);
    doc.moveTo(MARGIN_LEFT, y).lineTo(PAGE_WIDTH - MARGIN_RIGHT, y).lineWidth(1).stroke();
    y += 12;
    doc.fontSize(12).font("Helvetica-Bold");
    doc.text("Total", MARGIN_LEFT, y);
    doc.text(formatAmount(data.grandTotal), COL_TOTAL_X, y, {
      width: COL_TOTAL_W,
      align: "right",
    });
    y += 18;
    doc.fontSize(8).font("Helvetica");
    doc.text("keine MWST", MARGIN_LEFT, y);
    y += 20;

    const isPaid = !!data.paidAt;
    // Issue #237: a zero-amount "free" bill (e.g. Interne Nutzung) is
    // recorded for the books but has no payable balance — replace the
    // QR-bill section and the regular "Bezahlt via …" notice with a
    // dedicated nothing-to-pay block.
    const isFreeZero =
      data.paidVia === "free" && data.grandTotal === 0;

    if (isFreeZero) {
      // --- Nothing-to-pay notice (zero-amount bill) ---
      y = ensureSpace(doc, y, 40);
      doc.fontSize(11).font("Helvetica-Bold");
      doc.text("Keine Zahlung erforderlich", MARGIN_LEFT, y);
      y += 16;
      doc.fontSize(9).font("Helvetica");
      const billKind = classifyBillKind(data.checkouts.map((c) => checkoutKind(c, data)));
      const subject = {
        visit: "diesen Besuch",
        membership: "diese Mitgliedschaft",
        purchase: "diesen Einkauf",
      }[billKind];
      doc.text(
        `Für ${subject} ist nichts zu bezahlen (Betrag ${data.currency} 0.00).`,
        MARGIN_LEFT,
        y,
      );

      addPageFooters(doc, data, doc.bufferedPageRange().count);
    } else if (isPaid) {
      // --- Paid notice ---
      y = ensureSpace(doc, y, 54);
      doc.fontSize(11).font("Helvetica-Bold");
      doc.text(paidHeading(data, formatDateOnly(data.paidAt!)), MARGIN_LEFT, y);
      y += 16;
      doc.fontSize(9).font("Helvetica");
      if (data.onlinePaymentReference) {
        doc.text(`Zahlungsreferenz: ${data.onlinePaymentReference}`, MARGIN_LEFT, y);
        y += 14;
      }
      doc.text("Diese Rechnung wurde bereits beglichen. Vielen Dank!", MARGIN_LEFT, y);
      if (isRenewal) {
        y += 20;
        y = renderVorstandSignoff(doc, y);
      }

      // Like the QR slip, the terminal's receipt is an attachment, not part
      // of the bill's flow: it gets its own last page. Unlike the slip that
      // page is numbered — it belongs to the document — but carries no
      // "Übertrag" since nothing carries over onto it.
      const contentPages = doc.bufferedPageRange().count;
      if (data.terminalReceiptText) {
        doc.addPage();
        renderTerminalReceipt(doc, data.terminalReceiptText);
      }
      addPageFooters(doc, data, doc.bufferedPageRange().count, contentPages);
    } else if (paidMethodInfo) {
      // --- Paid-during-checkout notice (issue #251) ---
      // The user said they paid (TWINT via RaiseNow); we have no
      // bank-side confirmation yet, so the PDF doesn't claim "Bezahlt".
      // The QR-bill payment slip is intentionally omitted — folks who
      // already paid in the app shouldn't think they need to pay again.
      // The email surfaces the kasse@ contact for the "payment didn't go
      // through" recovery path.
      y = ensureSpace(doc, y, 40);
      doc.fontSize(11).font("Helvetica-Bold");
      doc.text(`Zahlweise: ${paidMethodInfo.label}`, MARGIN_LEFT, y);
      y += 16;
      doc.fontSize(9).font("Helvetica");
      doc.text(
        `Du hast deinen Self-Checkout mit ${paidMethodInfo.label} abgeschlossen. Falls die Zahlung nicht durchgegangen ist, melde dich bitte bei der Kasse.`,
        MARGIN_LEFT,
        y,
        { width: CONTENT_WIDTH },
      );

      addPageFooters(doc, data, doc.bufferedPageRange().count);
    } else if (data.paymentMethod && PAYMENT_METHOD_INFO[data.paymentMethod].isAggregated) {
      // --- Sammelrechnung notice (issue #251) ---
      // Goes onto next month's Sammelrechnung — no QR slip needed.
      y = ensureSpace(doc, y, 40);
      doc.fontSize(11).font("Helvetica-Bold");
      doc.text("Zahlweise: Sammelrechnung", MARGIN_LEFT, y);
      y += 16;
      doc.fontSize(9).font("Helvetica");
      doc.text(
        "Dieser Betrag wird der nächsten Sammelrechnung am 1. des nächsten Monats hinzugefügt.",
        MARGIN_LEFT,
        y,
        { width: CONTENT_WIDTH },
      );

      addPageFooters(doc, data, doc.bufferedPageRange().count);
    } else {
      // --- Payment terms (rechnung or pre-ack default) ---
      y = ensureSpace(doc, y, 30);
      doc.fontSize(9).font("Helvetica");
      // Renewals drop the "Besten Dank." because the Vorstand sign-off
      // follows directly — thanks + greeting back to back read redundant.
      doc.text(
        isRenewal
          ? "Zahlbar innert 30 Tagen."
          : "Zahlbar innert 30 Tagen. Besten Dank.",
        MARGIN_LEFT,
        y,
      );
      y += 20;
      if (isRenewal) {
        y = renderVorstandSignoff(doc, y);
      }

      // --- Swiss QR Bill (added on a new page by swissqrbill) ---
      const contentPages = doc.bufferedPageRange().count;
      // Issue #269: pre-fill the "Zahlbar durch" debtor section when we
      // have a billing address. Recipients without one (guests, members
      // without a stored address) intentionally omit the debtor so the
      // printed QR bill leaves the box empty for handwriting — the
      // name-only recipient block (#658) is deliberately NOT mirrored
      // here — a debtor without a postal address is not a valid QR-bill.
      // Country is hardcoded "CH" — the billingAddress shape doesn't
      // carry a country and the whole product is Swiss-only
      // (creditor.country is hardcoded upstream).
      const billingAddr = data.billingAddress;
      const debtor = billingAddr
        ? {
            // Firma → use the company line; registered users → person name.
            name: billingAddr.company || data.recipientName,
            address: billingAddr.street,
            zip: billingAddr.zip,
            city: billingAddr.city,
            country: "CH",
          }
        : undefined;
      const qrBill = new SwissQRBill({
        currency: payment.currency as "CHF" | "EUR",
        amount: data.grandTotal,
        creditor: {
          account: payment.iban,
          name: payment.recipientName,
          address: payment.recipientStreet,
          zip: payment.recipientPostalCode,
          city: payment.recipientCity,
          country: payment.recipientCountry,
        },
        ...(debtor && { debtor }),
        reference: generateScorReference(String(data.referenceNumber).padStart(9, "0")),
      }, { language: "DE" });
      // Issue #464: force the QR slip onto its own dedicated last page rather
      // than letting swissqrbill drop it at the bottom of the last content
      // page (where it would inherit that page's footer). `contentPages` was
      // captured before this addPage(), so the footer pass below excludes the
      // QR page — it carries no Seite N/N, no reference line, no Übertrag.
      doc.addPage();
      qrBill.attachTo(doc);

      // Number only content pages, not the QR bill page
      addPageFooters(doc, data, contentPages);
    }

    doc.end();
  });
}

/**
 * Add page footers with page numbers and carry-over text.
 * @param contentPages Number of numbered pages (excludes QR bill page)
 * @param flowPages Pages the bill's content flows across; numbered pages
 *   after them (the terminal receipt) carry no "Übertrag"
 */
function addPageFooters(
  doc: PDFKit.PDFDocument,
  data: InvoiceData,
  contentPages: number,
  flowPages: number = contentPages,
): void {
  const totalPages = contentPages;
  const footerY = PAGE_HEIGHT - 40;

  for (let i = 0; i < contentPages; i++) {
    doc.switchToPage(i);

    // Page number + reference in footer (lineBreak: false to prevent auto-pagination)
    doc.fontSize(8).font("Helvetica");
    doc.text(
      `${formatBillReference(data)}`,
      MARGIN_LEFT, footerY,
      { width: CONTENT_WIDTH / 2, align: "left", lineBreak: false }
    );
    doc.text(
      `Seite ${i + 1} / ${totalPages}`,
      MARGIN_LEFT + CONTENT_WIDTH / 2, footerY,
      { width: CONTENT_WIDTH / 2, align: "right", lineBreak: false }
    );

    // "Übertrag" on continuation pages (page 2+)
    if (i > 0 && i < flowPages) {
      doc.fontSize(8).font("Helvetica-Oblique");
      doc.text("Übertrag von vorheriger Seite", MARGIN_LEFT, 50, { lineBreak: false });
    }
  }
}

/** Render column headers for the item table */
function renderTableHeader(doc: PDFKit.PDFDocument, y: number): number {
  y = ensureSpace(doc, y, 20);
  doc.fontSize(8).font("Helvetica-Bold");
  doc.text("Beschreibung", MARGIN_LEFT + INDENT, y, { width: COL_DESC_W - INDENT });
  doc.text("Einh.", COL_UNIT_X, y, { width: COL_UNIT_W, align: "right" });
  doc.text("Anz.", COL_QTY_X, y, { width: COL_QTY_W, align: "right" });
  doc.text("Preis", COL_PRICE_X, y, { width: COL_PRICE_W, align: "right" });
  doc.text("Total", COL_TOTAL_X, y, { width: COL_TOTAL_W, align: "right" });
  y += 12;
  doc.moveTo(MARGIN_LEFT + INDENT, y).lineTo(PAGE_WIDTH - MARGIN_RIGHT, y).lineWidth(0.5).stroke();
  y += 4;
  return y;
}

/** Render a single item row */
function renderItemRow(
  doc: PDFKit.PDFDocument,
  y: number,
  description: string,
  unit: string,
  qty: number | null,
  unitPrice: number | null,
  totalPrice: number
): number {
  y = ensureSpace(doc, y, 14);
  doc.fontSize(9).font("Helvetica");
  doc.text(description, MARGIN_LEFT + INDENT, y, { width: COL_DESC_W - INDENT });
  if (unit) {
    doc.text(unit, COL_UNIT_X, y, { width: COL_UNIT_W, align: "right" });
  }
  if (qty !== null) {
    doc.text(formatQty(qty), COL_QTY_X, y, { width: COL_QTY_W, align: "right" });
  }
  if (unitPrice !== null) {
    doc.text(formatAmount(unitPrice), COL_PRICE_X, y, { width: COL_PRICE_W, align: "right" });
  }
  doc.text(formatAmount(totalPrice), COL_TOTAL_X, y, { width: COL_TOTAL_W, align: "right" });
  y += 14;
  return y;
}

/** Render a subtotal row */
function renderSubtotalRow(doc: PDFKit.PDFDocument, y: number, total: number): number {
  y = ensureSpace(doc, y, 14);
  doc.fontSize(9).font("Helvetica-Bold");
  doc.text("Zwischentotal", MARGIN_LEFT + INDENT, y, { width: COL_DESC_W - INDENT });
  doc.text(formatAmount(total), COL_TOTAL_X, y, { width: COL_TOTAL_W, align: "right" });
  y += 16;
  doc.font("Helvetica");
  return y;
}

/**
 * Render a per-section discount row spelling out *why* an amount was
 * waived (issue #284). Marco's bill silently showed full prices but a 0.00
 * total — this makes the waiver explicit on the section it applies to,
 * e.g. "Freiwilligengruppe: keine Maschinengebühren   -25.00".
 *
 * `waived` is a positive amount; it's rendered as a negative figure.
 */
function renderDiscountRow(
  doc: PDFKit.PDFDocument,
  y: number,
  label: string,
  waived: number,
): number {
  y = ensureSpace(doc, y, 14);
  doc.fontSize(9).font("Helvetica-Oblique");
  doc.text(label, MARGIN_LEFT + INDENT, y, { width: COL_DESC_W + COL_UNIT_W + COL_QTY_W + COL_PRICE_W - INDENT });
  doc.text(`-${formatAmount(waived)}`, COL_TOTAL_X, y, { width: COL_TOTAL_W, align: "right" });
  y += 14;
  doc.font("Helvetica");
  return y;
}

/** Round to centimes for display sums. */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Wallee's cardholder receipt for a terminal payment, printed verbatim on
 * a page of its own: Wallee requires the transaction details (masked card,
 * Trm-Id, auth code) on the customer's document (ADR-0051). Monospace keeps
 * its 40-column layout; the block sits centred on the page, as the slip
 * from a till would. Wallee's customer receipt is about 20 lines, far below
 * the ~55 a page holds, so it never needs a page break.
 */
function renderTerminalReceipt(doc: PDFKit.PDFDocument, text: string): void {
  const lines = text.split("\n");
  const fontSize = 10;
  const lineHeight = 12;
  const headingGap = 24;
  doc.fontSize(fontSize).font("Courier");
  const blockWidth = Math.max(...lines.map((line) => doc.widthOfString(line)));
  const x = MARGIN_LEFT + (CONTENT_WIDTH - blockWidth) / 2;
  const blockHeight = headingGap + lines.length * lineHeight;
  let y = Math.max(60, (USABLE_HEIGHT - blockHeight) / 2);

  doc.fontSize(11).font("Helvetica-Bold");
  doc.text("Zahlungsbeleg Terminal", MARGIN_LEFT, y, { width: CONTENT_WIDTH, align: "center" });
  y += headingGap;
  doc.fontSize(fontSize).font("Courier");
  for (const line of lines) {
    doc.text(line, x, y, { lineBreak: false });
    y += lineHeight;
  }
  doc.font("Helvetica");
}

/** "Beste Grüsse / Der Vorstand" block on renewal invoices (issue #323). */
function renderVorstandSignoff(doc: PDFKit.PDFDocument, y: number): number {
  y = ensureSpace(doc, y, 30);
  doc.fontSize(9).font("Helvetica");
  doc.text("Beste Grüsse", MARGIN_LEFT, y);
  y += 12;
  doc.text("Der Vorstand Offene Werkstatt Wädenswil", MARGIN_LEFT, y);
  y += 20;
  return y;
}

function checkoutKind(checkout: InvoiceCheckout, data: InvoiceData): CheckoutKind {
  return classifyCheckoutKind({
    usageType: checkout.usageType,
    items: checkout.items,
    membershipCatalogId: data.membershipCatalogId,
  });
}

function renderCheckoutSection(
  doc: PDFKit.PDFDocument,
  y: number,
  checkout: InvoiceCheckout,
  data: InvoiceData
): number {
  // Per-usage-type discount multipliers (issue #284). Section amounts in
  // InvoiceCheckout are RAW (pre-discount); the multipliers say how much of
  // each section is actually billed. `regular` has all-1 multipliers, so
  // no discount rows are rendered for it. This is the VISIT's type — it
  // only drives the machine / material waivers; each person's usage fee is
  // already net on their own row (issue #605).
  const discount = usageDiscount(checkout.usageType as UsageType);
  const discountLabel = USAGE_DISCOUNT_LABELS[checkout.usageType as UsageType];

  // Date header, worded by what the checkout was (issue #660). A membership
  // gets none: the "Mitgliedschaft" block heading follows directly. That
  // also covers the renewal, whose synthetic checkout (renewalInvoicer cron)
  // holds only the membership (issue #323).
  const kind = checkoutKind(checkout, data);
  if (kind !== "membership") {
    y = ensureSpace(doc, y, 30);
    doc.fontSize(11).font("Helvetica-Bold");
    doc.text(
      `${kind === "visit" ? "Besuch" : "Einkauf"} vom ${formatDate(checkout.date)}`,
      MARGIN_LEFT,
      y,
    );
    y += 20;
  }

  // Issue #262/#263: break the Vereinsmitgliedschaft SKU out of the workshop
  // groups into a dedicated "Mitgliedschaft" block at the very top of the
  // checkout's items. Marco's complaint was that the membership read as a
  // "Diverses" material purchase. When no membership SKU is configured (or
  // none is present) the partition leaves `otherItems` as the full set and
  // the workshop loop renders exactly as before.
  //
  // Computed here (before Nutzungsgebühren) because the membership-only case
  // suppresses the Nutzungsgebühren block — see below.
  const { membershipItems, otherItems } = partitionMembership(checkout.items, {
    membershipCatalogId: data.membershipCatalogId,
  });

  // Issue #262/#263: a membership-only checkout (membership item present, no
  // other items, no entry fee) suppresses the Nutzungsgebühren block, mirroring
  // the checkout summary's `membershipOnly` view (step-checkout.tsx) which hides
  // the three regular buckets and shows only the Vereinsmitgliedschaft section.
  // CRITICAL: this is scoped to membership-only — a non-membership zero-fee bill
  // (e.g. interne Nutzung, materialbezug without a membership) must STILL render
  // Nutzungsgebühren so the recipient is identified (issue #269).
  //
  // `checkout.entryFees` is the RAW (standard) fee under issue #284, so a
  // waived usage type (materialbezug, Freiwilligengruppe, intern) has a
  // non-zero raw fee. Gate on the NET entry fees (each person's own
  // discount, issue #605) — that is what "no entry fee billed" means.
  const netEntryFees = round2(
    checkout.personEntryFees.reduce((sum, pf) => sum + pf.netFee, 0),
  );
  const isMembershipOnly =
    membershipItems.length > 0 &&
    otherItems.length === 0 &&
    netEntryFees === 0;

  // Nutzungsgebühren (entry fees). Always rendered when persons are
  // present so the invoice shows who attended — even for usage types
  // where the per-person fee is 0 (e.g. interne Nutzung, materialbezug).
  // See issue #269: Marco's bill omitted the user line because the fee
  // was zero, leaving the recipient unclear. The membership-only carve-out
  // above is the one exception.
  if (checkout.personEntryFees.length > 0 && !isMembershipOnly) {
    const purchase = isPurchaseOnly(checkout);
    y = ensureSpace(doc, y, 20 + checkout.persons.length * 14 + 30);
    doc.fontSize(10).font("Helvetica-Bold");
    doc.text("Nutzungsgebühren", MARGIN_LEFT, y);
    y += 16;

    y = renderTableHeader(doc, y);

    for (const pf of checkout.personEntryFees) {
      // Each row names the person's usage type unless regular and shows
      // what they pay (BIL-38, issue #605). Issue #268: a person who already
      // paid the daily usage fee earlier the same business day is billed 0
      // here — spell out *why* so the zero doesn't read as an error.
      let label = `${pf.name} (${USER_TYPE_LABELS[pf.userType] ?? pf.userType})`;
      if (pf.usageType !== "regular") {
        // On a purchase-only checkout (CHK-9) nobody works in the workshop,
        // so there is nobody to accompany; "Begleitung" would misdescribe
        // the buyer.
        const usageLabel =
          pf.usageType === "materialbezug" && purchase
            ? "Nur Materialbezug"
            : USAGE_TYPE_LABELS[pf.usageType] ?? pf.usageType;
        label += ` · ${usageLabel}`;
      }
      if (pf.waivedToday) label += " — heute bereits abgerechnet";
      y = renderItemRow(doc, y, label, "", 1, pf.netFee, pf.netFee);
    }
    y = renderSubtotalRow(doc, y, netEntryFees);
  }

  if (membershipItems.length > 0) {
    y = renderItemGroup(doc, y, "Mitgliedschaft", membershipItems);
  }

  // Items grouped by workshop (membership items already removed).
  const itemsByWorkshop = groupItemsByWorkshop(otherItems);
  const sortedWorkshops = Object.keys(itemsByWorkshop).sort((a, b) => {
    const orderA = data.workshops[a]?.order ?? 999;
    const orderB = data.workshops[b]?.order ?? 999;
    return orderA - orderB;
  });

  for (const workshopId of sortedWorkshops) {
    const items = itemsByWorkshop[workshopId];
    const workshopLabel = data.workshops[workshopId]?.label ?? workshopId;

    y = ensureSpace(doc, y, 20 + items.length * 14 + 30);
    doc.fontSize(10).font("Helvetica-Bold");
    doc.text(workshopLabel, MARGIN_LEFT, y);
    y += 16;

    y = renderTableHeader(doc, y);

    let workshopTotal = 0;
    let machineRaw = 0;
    let materialRaw = 0;
    for (const item of items) {
      if (item.pricingModel === "sla") {
        // SLA has two pricing axes (resin volume + layer count); the single
        // quantity × unitPrice column pair can't express that without reading
        // as an arithmetic falsehood. Render the axes in the description and
        // skip the middle columns — only totalPrice stays.
        const axes = (item.formInputs ?? [])
          .map((fi) => `${formatQty(fi.quantity)} ${formInputUnitLabel(fi.unit)}`)
          .join(" · ");
        const desc = axes ? `${item.description} (${axes})` : item.description;
        y = renderItemRow(doc, y, desc, "", null, null, item.totalPrice);
      } else {
        const unit = unitLabel(item.pricingModel);
        y = renderItemRow(doc, y, item.description, unit, item.quantity, item.unitPrice, item.totalPrice);
      }
      workshopTotal += item.totalPrice;
      // Split by section so the right discount multiplier applies:
      // type "machine" = machine usage, everything else = material.
      if (isMachineItem(item)) machineRaw += item.totalPrice;
      else materialRaw += item.totalPrice;
    }
    y = renderSubtotalRow(doc, y, workshopTotal);

    // Per-section waivers within the workshop (issue #284). volunteering and
    // intern waive machine usage; intern also waives material.
    const machineWaived = round2(machineRaw * (1 - discount.machine));
    if (machineWaived > 0 && discountLabel) {
      y = renderDiscountRow(
        doc,
        y,
        `${discountLabel}: keine Maschinengebühren`,
        machineWaived,
      );
    }
    const materialWaived = round2(materialRaw * (1 - discount.material));
    if (materialWaived > 0 && discountLabel) {
      // Services (Brennen, issue #685) share the material bucket; word the
      // waiver after what this workshop actually holds.
      const labels = materialSectionLabels(items.filter((i) => !isMachineItem(i)));
      y = renderDiscountRow(
        doc,
        y,
        `${discountLabel}: ${labels.noneBilled} verrechnet`,
        materialWaived,
      );
    }
  }

  // Donation (label: "Spende"). The underlying field is still named `tip`
  // for back-compat with already-issued bills and the persisted
  // `checkout.summary.tip` shape; only the rendered label changed — see
  // issue #250.
  if (checkout.tip > 0) {
    y = ensureSpace(doc, y, 30);
    doc.fontSize(10).font("Helvetica-Bold");
    doc.text("Spende", MARGIN_LEFT, y);
    y += 16;
    doc.font("Helvetica").fontSize(9);
    doc.text(formatAmount(checkout.tip), COL_TOTAL_X, y, {
      width: COL_TOTAL_W,
      align: "right",
    });
    y += 18;
  }

  return y;
}

function groupItemsByWorkshop(
  items: InvoiceCheckout["items"]
): Record<string, InvoiceCheckout["items"]> {
  const groups: Record<string, InvoiceCheckout["items"]> = {};
  for (const item of items) {
    const ws = item.workshop;
    if (!groups[ws]) groups[ws] = [];
    groups[ws].push(item);
  }
  return groups;
}

/**
 * Render a labeled group of checkout items: a bold heading, the column
 * header, one row per item (SLA items render their pricing axes inline),
 * and a Zwischentotal. Shared by the per-workshop groups and the
 * Vereinsmitgliedschaft block (issue #262/#263) so they look identical.
 */
function renderItemGroup(
  doc: PDFKit.PDFDocument,
  y: number,
  label: string,
  items: InvoiceCheckout["items"]
): number {
  y = ensureSpace(doc, y, 20 + items.length * 14 + 30);
  doc.fontSize(10).font("Helvetica-Bold");
  doc.text(label, MARGIN_LEFT, y);
  y += 16;

  y = renderTableHeader(doc, y);

  let groupTotal = 0;
  for (const item of items) {
    if (item.pricingModel === "sla") {
      // SLA has two pricing axes (resin volume + layer count); the single
      // quantity × unitPrice column pair can't express that without reading
      // as an arithmetic falsehood. Render the axes in the description and
      // skip the middle columns — only totalPrice stays.
      const axes = (item.formInputs ?? [])
        .map((fi) => `${formatQty(fi.quantity)} ${formInputUnitLabel(fi.unit)}`)
        .join(" · ");
      const desc = axes ? `${item.description} (${axes})` : item.description;
      y = renderItemRow(doc, y, desc, "", null, null, item.totalPrice);
    } else {
      const unit = unitLabel(item.pricingModel);
      y = renderItemRow(doc, y, item.description, unit, item.quantity, item.unitPrice, item.totalPrice);
    }
    groupTotal += item.totalPrice;
  }
  return renderSubtotalRow(doc, y, groupTotal);
}

