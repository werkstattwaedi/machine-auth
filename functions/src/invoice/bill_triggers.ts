// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Bill lifecycle triggers and retry:
 * - onBillCreate: fast path — attempt PDF generation + email
 * - retryBillProcessing: scheduled hourly — retry failures
 *
 * PDF generation and email sending use optimistic locking via timestamp
 * fields (pdfGeneratedAt, emailSentAt) to prevent concurrent processing.
 * Failures are logged to the operations_log collection for debugging.
 */

import * as logger from "firebase-functions/logger";
import {
  onDocumentCreated,
  onDocumentUpdated,
} from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret, defineString } from "firebase-functions/params";
import { DocumentReference, getFirestore, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { downloadUrlFor, pdfSaveOptions } from "../util/storage_download";
import { formatWorkshopDateTime } from "../util/workshop_timezone";
import { billFileName, formatBillReference } from "./types";
import { logOperationError } from "../operations_log";
import { contractVariables, templateRef } from "../util/resend_template";
// The recipient resolver lives in its own module (`util/checkout_recipient`)
// so the stale-checkout reminder cron can reuse it without importing this
// module's PDF stack (#531). Re-exported to preserve the existing surface.
import {
  resolveBillRecipientEmail,
  resolveRecipientEmail,
} from "../util/checkout_recipient";
export { resolveRecipientEmail };
import { loadMembershipCatalogId } from "../membership/shared";
import { loadRecipient } from "./resolve_recipient";
import { processMembershipForAckedBill } from "../membership/process_membership_payment";
import type { BillDocumentType } from "@oww/shared";
import type {
  BillEntity,
  InvoiceData,
  InvoiceCheckout,
  PaymentConfig,
  WorkshopInfo,
  PersonEntryFee,
} from "./types";
import type {
  CheckoutEntity,
  CheckoutItemEntity,
  PaymentMethod,
} from "../types/firestore_entities";
import {
  BILL_DOCUMENT_INFO,
  PAYMENT_METHOD_INFO,
  billDocumentOf,
  billMail,
  billMailFor,
  billPaymentMethodOf,
  isCollectedBeleg,
  classifyBillKind,
  classifyCheckoutKind,
  usageDiscount,
  type CheckoutKind,
  type MailName,
} from "@oww/shared";

// --- Params ---

const paymentIban = defineString("PAYMENT_IBAN");
const paymentRecipientName = defineString("PAYMENT_RECIPIENT_NAME");
const paymentRecipientStreet = defineString("PAYMENT_RECIPIENT_STREET");
const paymentRecipientPostalCode = defineString("PAYMENT_RECIPIENT_POSTAL_CODE");
const paymentRecipientCity = defineString("PAYMENT_RECIPIENT_CITY");
const paymentRecipientCountry = defineString("PAYMENT_RECIPIENT_COUNTRY");
const paymentCurrency = defineString("PAYMENT_CURRENCY");

const resendApiKey = defineSecret("RESEND_API_KEY");
const resendFromEmail = defineString("RESEND_FROM_EMAIL");
// Contact address surfaced on the receipt, Beleg, Sammelrechnung and
// correction mails. Set in the operations repo per env.
const kasseEmail = defineString("KASSE_EMAIL", { default: "" });
// Stale lock threshold: if a lock is older than this, treat it as failed
const STALE_LOCK_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Thrown by `assembleInvoiceData` when none of a bill's referenced
 * checkouts still exist (issue #364). This is an expected lifecycle
 * outcome — the only realistic way a bill loses *all* its checkouts is
 * the documented cleanup/delete path (e2e `clearCollections`,
 * `cleanupAbandonedCheckouts` #318, admin delete). `tryGeneratePdf`
 * catches this specific type, skips the PDF, and does NOT write an
 * `operations_log` entry, so it doesn't masquerade as a genuine PDF
 * failure. Any other error keeps the existing error + operations_log path.
 */
export class MissingCheckoutsError extends Error {
  constructor(billId: string) {
    super(`Bill ${billId}: all referenced checkouts are missing`);
    this.name = "MissingCheckoutsError";
  }
}

/**
 * Standard (regular) per-person entry fee from
 * `config/pricing.entryFees.{userType}.regular`. The usage-type discount
 * is applied separately by the renderer (issue #284) so the invoice can
 * show the raw fee with a per-section "waived" note rather than a silent
 * zero. The `usageType` argument is kept for error context only.
 *
 * Throws when the config row is missing (issue #149). The previous silent
 * fallback shipped hardcoded prices that diverged from the seeded
 * production values, so a misconfigured Firestore document would have
 * silently misbilled every checkout. Throwing here puts the bill into
 * the documented "needs ops attention" state via the trigger's existing
 * logOperationError path instead of emitting a wrong PDF.
 */
function calculateEntryFee(
  userType: string,
  usageType: string,
  configFees?: Record<string, Record<string, number>> | null,
): number {
  if (configFees) {
    const row = configFees[userType];
    if (row && "regular" in row) {
      const standard = row["regular"];
      if (typeof standard === "number") return standard;
    }
  }
  throw new Error(
    `Pricing config missing standard entry fee for ${userType} (usageType ${usageType})`,
  );
}

// --- Helpers ---

function buildPaymentConfig(): PaymentConfig {
  return {
    iban: paymentIban.value(),
    recipientName: paymentRecipientName.value(),
    recipientStreet: paymentRecipientStreet.value(),
    recipientPostalCode: paymentRecipientPostalCode.value(),
    recipientCity: paymentRecipientCity.value(),
    recipientCountry: paymentRecipientCountry.value(),
    currency: paymentCurrency.value() || "CHF",
  };
}

/**
 * Assemble InvoiceData from a bill and its checkouts.
 */
async function assembleInvoiceData(
  bill: BillEntity,
  billId: string,
): Promise<InvoiceData> {
  const db = getFirestore();

  // Load pricing config
  const pricingDoc = await db.doc("config/pricing").get();
  const pricingData = pricingDoc.data() as {
    workshops?: Record<string, WorkshopInfo>;
    entryFees?: Record<string, Record<string, number>>;
  } | undefined;
  const workshops = pricingData?.workshops ?? {};
  const configFees = pricingData?.entryFees ?? null;

  // Issue #262/#263: resolve the Vereinsmitgliedschaft catalog id once so the
  // renderer can break membership items out of the workshop groups into a
  // dedicated "Mitgliedschaft" block. Null when no membership SKU is
  // configured — the renderer then groups items exactly as before.
  const membershipCatalogId = await loadMembershipCatalogId(db);

  // Load all checkouts. A referenced checkout may no longer exist
  // (issue #364): e2e `clearCollections`, `cleanupAbandonedCheckouts`
  // (#318), or an admin delete can remove a checkout while a bill still
  // references it. `doc.data()` would be `undefined` and reading
  // `.persons` throws — so partition into present/missing and only work
  // with the survivors. Keep the present docs in their original order so
  // the index-based zip with `checkoutItems` stays aligned.
  const allCheckoutDocs = await Promise.all(
    bill.checkouts.map((ref) => ref.get()),
  );

  const checkoutDocs = allCheckoutDocs.filter((doc) => doc.exists);
  for (const doc of allCheckoutDocs) {
    if (!doc.exists) {
      logger.warn(
        `assembleInvoiceData: bill ${billId} references missing checkout ${doc.ref.path}, skipping it`,
      );
    }
  }

  // No surviving checkouts — nothing to render. Signal the expected
  // missing-checkouts lifecycle so the caller skips the PDF without
  // logging a spurious operations_log error.
  if (checkoutDocs.length === 0) {
    throw new MissingCheckoutsError(billId);
  }

  const checkoutItems = await Promise.all(
    checkoutDocs.map(async (doc) => {
      const itemsSnap = await doc.ref.collection("items").get();
      return itemsSnap.docs.map((d) => d.data() as CheckoutItemEntity);
    }),
  );

  // Assemble invoice checkouts
  const invoiceCheckouts: InvoiceCheckout[] = checkoutDocs.map((doc, i) => {
    const data = doc.data() as CheckoutEntity;
    const items = checkoutItems[i];

    // Daily-fee dedup (issue #268): a person flagged `entryFeeWaivedToday`
    // already paid the daily usage fee earlier the same Zurich business
    // day, so the close path zeroed their contribution to the bill total.
    // Re-derive their fee as 0 here too so the PDF's per-person breakdown
    // stays consistent with the billed amount; `waivedToday` lets the
    // renderer annotate the row ("heute bereits abgerechnet").
    //
    // Each person's own usage type discounts their fee (issue #605); older
    // checkouts carry only the visit's. `fee` stays RAW so `entryFees`
    // matches the summary's raw section; `netFee` is what the row shows.
    const personEntryFees: PersonEntryFee[] = data.persons.map((person) => {
      const usageType = person.usageType ?? data.usageType;
      const fee = person.entryFeeWaivedToday
        ? 0
        : calculateEntryFee(person.userType, usageType, configFees);
      return {
        name: person.name,
        userType: person.userType,
        fee,
        usageType,
        netFee: Math.round(fee * usageDiscount(usageType).entryFee * 100) / 100,
        waivedToday: person.entryFeeWaivedToday === true,
      };
    });
    const entryFees = personEntryFees.reduce((sum, pf) => sum + pf.fee, 0);

    const machineCost = data.summary?.machineCost ?? 0;
    const materialCost = data.summary?.materialCost ?? 0;
    const tip = data.summary?.tip ?? 0;
    const totalPrice = data.summary?.totalPrice ?? (entryFees + machineCost + materialCost + tip);

    return {
      date: data.created.toDate(),
      usageType: data.usageType,
      persons: data.persons,
      personEntryFees,
      items,
      workshopsVisited: data.workshopsVisited,
      entryFees,
      machineCost,
      materialCost,
      tip,
      totalPrice,
    };
  });

  // Recipient block (issues #269, #658): resolved from the account holder
  // (`bill.userId` / `checkout.userId`) rather than `persons[].userRef`,
  // which the close path never stores. See resolve_recipient.ts for the
  // resolution order.
  const { billingAddress, recipientName } = await loadRecipient(
    bill,
    checkoutDocs.map((doc) => doc.data() as CheckoutEntity),
  );

  // The bill's committed method gates the QR-bill payment slip (#251):
  // null for a CHF 0 bill or a legacy one nobody committed. A bill minted
  // before ADR-0052 has it only on its first checkout, and a
  // Sammelrechnung's checkouts name the Sammelrechnung method although the
  // bill itself is paid by QR slip — `billPaymentMethodOf` resolves both.
  const primaryCheckoutData = checkoutDocs[0]?.data() as CheckoutEntity | undefined;
  const legacyCheckoutMethod = primaryCheckoutData?.paymentMethod ?? null;
  const paymentMethod = billPaymentMethodOf(bill, legacyCheckoutMethod);

  // Corrected re-issue (ADR-0042): one extra read for the superseded bill's
  // number and date so the PDF can state what it replaces.
  let supersedes: InvoiceData["supersedes"] = null;
  if (bill.supersedesBillRef) {
    const previousSnap = await bill.supersedesBillRef.get();
    const previous = previousSnap.data() as BillEntity | undefined;
    if (previous) {
      supersedes = {
        reference: formatBillReference(previous),
        date: previous.created.toDate(),
        reason: bill.correctionReason ?? "",
      };
    }
  }

  return {
    referenceNumber: bill.referenceNumber,
    invoiceDate: new Date(),
    billingAddress,
    recipientName,
    checkouts: invoiceCheckouts,
    workshops,
    grandTotal: bill.amount,
    currency: bill.currency,
    paidAt: bill.paidAt?.toDate() ?? null,
    paidVia: bill.paidVia ?? null,
    terminalReceiptText: bill.walleeReceiptText ?? null,
    terminalPaymentBrand: bill.walleePaymentBrand ?? null,
    onlinePaymentReference:
      bill.paidVia === "wallee_web" ? bill.walleeTransactionId ?? null : null,
    paymentMethod,
    document: billDocumentOf(bill, legacyCheckoutMethod),
    source: bill.source ?? "checkout",
    membershipCatalogId,
    supersedes,
  };
}


// --- Async processing with optimistic locking ---

/**
 * Attempt to generate a PDF for a bill. Uses pdfGeneratedAt as an
 * optimistic lock to prevent concurrent generation.
 *
 * Returns true if the PDF was generated (or already exists).
 *
 * Exported for integration testing — invoked directly to bypass the
 * Firestore trigger wrapper.
 */
export async function tryGeneratePdf(
  billId: string,
  options: { force?: boolean } = {},
): Promise<boolean> {
  const db = getFirestore();
  const billRef = db.collection("bills").doc(billId);

  const billDoc = await billRef.get();
  if (!billDoc.exists) return false;
  const bill = billDoc.data() as BillEntity;

  // Already generated — `force` bypasses to allow ack-time regeneration
  // when the payment method changes the PDF content (#251).
  if (bill.storagePath && !options.force) return true;

  // Another process is working on it (and the lock isn't stale).
  //
  // `force` skips this check (issue #426): the create-path
  // `tryGeneratePdf` sets `pdfGeneratedAt` and never clears it on
  // success, so a completed bill still carries a recent timestamp. When
  // the user acks TWINT within STALE_LOCK_MS of checkout (the common
  // case), the ack-time force-regen would otherwise see that fresh
  // timestamp as a held lock and bail BEFORE regenerating — leaving the
  // create-time QR rechnung PDF attached while the email already
  // branded itself TWINT. The force callers (onBillUpdate) run
  // sequentially after the ack commit, so there is no real concurrent
  // generator to protect against here.
  if (bill.pdfGeneratedAt && !options.force) {
    const lockAge = Date.now() - bill.pdfGeneratedAt.toMillis();
    if (lockAge < STALE_LOCK_MS) return false;
    // Stale lock — clear it and proceed
    logger.warn(`Clearing stale PDF lock for bill ${billId} (${lockAge}ms old)`);
  }

  // Acquire lock
  await billRef.update({ pdfGeneratedAt: Timestamp.now() });

  try {
    const invoiceData = await assembleInvoiceData(bill, billId);
    const paymentConfig = buildPaymentConfig();
    // Lazy import: pdfkit + swissqrbill (~10 MB) shouldn't be in the cold-
    // start bundle of every other function exported from index.ts.
    const { buildInvoicePdf } = await import("./build_invoice_pdf.js");
    const pdfBuffer = await buildInvoicePdf(invoiceData, paymentConfig);

    const storagePath = `invoices/${billId}.pdf`;
    const bucket = getStorage().bucket();
    const file = bucket.file(storagePath);
    await file.save(pdfBuffer, pdfSaveOptions());

    await billRef.update({ storagePath });
    logger.info(`PDF generated for bill ${billId}`);
    return true;
  } catch (error) {
    // Release lock on failure
    await billRef.update({ pdfGeneratedAt: null });

    // Expected lifecycle: the bill's checkouts were all deleted
    // (issue #364). Skip the PDF quietly — do NOT write operations_log,
    // so this doesn't masquerade as a genuine PDF failure / page anyone.
    if (error instanceof MissingCheckoutsError) {
      logger.info(
        `PDF generation skipped for bill ${billId}: ${error.message}`,
      );
      return false;
    }

    const message = error instanceof Error ? error.message : String(error);
    logger.error(`PDF generation failed for bill ${billId}`, { error: message });
    await logOperationError("bills", billId, "pdf_generate", message);
    return false;
  }
}

/**
 * Attempt to send the invoice email for a bill. Uses emailSentAt as an
 * optimistic lock to prevent duplicate sends.
 *
 * Returns true if the email was sent (or already sent, or skipped in emulator).
 *
 * Exported for integration testing — invoked directly to bypass the
 * Firestore trigger wrapper.
 */
/**
 * Which mail of the email contract (ADR-0046) carries this bill. A
 * corrected re-issue and a membership renewal have their own copy, checked
 * first since they keep their original method and document; everything
 * else is keyed by the document and method properties (`billMailFor`) —
 * never a method id, so a new payment integration needs no new template.
 */
type BillMailName = Extract<
  MailName,
  "bill-correction" | "membership-renewal" | `bill-${ReturnType<typeof billMailFor>}`
>;

function pickBillMail(
  bill: BillEntity,
  document: BillDocumentType,
  method: PaymentMethod | null,
): BillMailName {
  if (bill.supersedesBillRef) return "bill-correction";
  if ((bill.source ?? "checkout") === "membership-renewal") return "membership-renewal";
  // "free" is no method: a CHF 0 bill has none (BIL-8) — paidVia says so.
  const choice = bill.paidVia === "free" ? "free" : method;
  return billMail(billMailFor(document, choice)) as BillMailName;
}

export async function trySendEmail(billId: string): Promise<boolean> {
  if (process.env.FUNCTIONS_EMULATOR === "true") {
    logger.info(`Emulator: skipping email for bill ${billId}`);
    return true;
  }

  const db = getFirestore();
  const billRef = db.collection("bills").doc(billId);

  const billDoc = await billRef.get();
  if (!billDoc.exists) return false;
  const bill = billDoc.data() as BillEntity;

  // Cancelled (ADR-0042): nothing to send and nothing to retry — keeps the
  // hourly sweep from mailing a never-sent original after its cancellation.
  if (bill.cancelledAt) return true;

  // Already established that this bill has nobody to mail (#651). Decided
  // once, below; re-deciding here would re-log the same warning on every
  // hourly retry for 24 h. Clear the field manually to re-arm the send.
  if (bill.emailSkippedReason) return true;

  const isBeleg = isCollectedBeleg(bill);

  // A replacement Beleg minted inside a Sammelrechnung revision (ADR-0042)
  // never mails on its own: its PDF rides along as an attachment of the
  // revision's correction mail (`correctedBillRefs`). An un-aggregated
  // replacement Beleg has no revision to ride on and mails itself.
  if (isBeleg && bill.supersedesBillRef && bill.aggregatedIntoBillRef) {
    return true;
  }

  // A Beleg for the Sammelrechnung (issue #245) is committed without a
  // payment-method ack stamp (the close mints it so, #750; before that a
  // later commit set the Sammelrechnung method). The member still wants an emailed receipt for
  // the visit — just not a payable invoice
  // (issue #405). So Belege bypass the ack gate; real invoices stay gated
  // on the customer's payment-method ack (issue #251). retryBillProcessing
  // also checks this, but the helper is exported and can be called directly
  // from tests / one-off scripts — keep the guard.
  if (!isBeleg && !bill.paymentMethodConfirmationTime) return false;

  // Of the CHF 0 bills only a checkout's Beleg (#790) and a corrected
  // re-issue (ADR-0042, the "replaced" mail) are mailed — not a CHF 0
  // renewal or Sammelrechnung, which the hourly retry would otherwise reach.
  if (bill.paidVia === "free" && !bill.supersedesBillRef && !isFreeCheckoutBeleg(bill)) {
    return false;
  }

  // No PDF yet — can't send email without attachment
  if (!bill.storagePath) return false;

  // Already sent or in-progress. On failure the catch block clears
  // emailSentAt to null so the retry picks it up. A process crash
  // mid-send would leave emailSentAt stuck — rare enough to handle manually.
  if (bill.emailSentAt) return false;

  // Corrected re-issue (ADR-0042): the superseded bill's number goes into
  // the copy, and a Sammelrechnung revision carries the replacement Belege
  // of the same commit as extra attachments. Their PDFs are generated right
  // before this call; if one is still missing, bail WITHOUT taking the lock
  // so the hourly retry sends once everything exists.
  const supersededBill = await loadSupersededBill(bill);
  const attachedBills = await loadCorrectedBills(bill, billId);
  if (attachedBills.some((a) => !a.bill.storagePath)) {
    logger.info(
      `Bill ${billId}: corrected Beleg PDF not ready yet, deferring the correction mail`,
    );
    return false;
  }

  // Get recipient email from first checkout
  if (bill.checkouts.length === 0) return false;
  const checkoutDoc = await bill.checkouts[0].get();
  if (!checkoutDoc.exists) return false;
  const checkout = checkoutDoc.data() as CheckoutEntity;
  // Recipient is the account holder (checkout.userId) — the other roster
  // lines are guests by name and are never mailed (issue #471, ADR-0048) —
  // or, for a guest checkout without an account holder, the e-mail the
  // guest typed at check-in (issue #651).
  const recipientEmail = await resolveBillRecipientEmail(checkout);
  if (!recipientEmail) {
    logger.warn(`Bill ${billId}: no recipient email, skipping`);
    // Mark once so `isEmailRetryDue` / the early return above keep the
    // hourly retry from re-logging this for the rest of the 24 h window.
    await billRef.update({ emailSkippedReason: "no-recipient" });
    return true; // Nothing to retry
  }

  // Committed by now, so a legacy bill's checkout method is the committed one.
  const paymentMethod = billPaymentMethodOf(bill, checkout.paymentMethod);
  const document = billDocumentOf(bill, checkout.paymentMethod);
  const mail = pickBillMail(bill, document, paymentMethod);

  // Acquire lock
  await billRef.update({ emailSentAt: Timestamp.now() });

  try {
    const bucket = getStorage().bucket();
    const file = bucket.file(bill.storagePath);
    // Unreachable in emulator mode today (early return above), but routed
    // through the emulator-aware helper so removing that skip can't strand
    // this path on unsignable getSignedUrl.
    const signedUrl = await downloadUrlFor(file, {
      action: "read",
      expires: Date.now() + 24 * 3600 * 1000,
    });

    const invoiceNumber = formatBillReference(bill);
    const recipientName = checkout.persons[0]?.name ?? "Kunde";
    const checkoutDate = formatWorkshopDateTime(
      checkout.created.toDate(),
      "dd. MMMM yyyy, HH:mm",
    );
    // Correction-only variables (ADR-0042).
    const correctedDocuments = attachedBills
      .map((a) => formatBillReference(a.bill))
      .join(", ");
    const cancelledDocuments = supersededBill
      ? (await cancelledWithoutReplacement(bill.supersedesBillRef!)).join(", ")
      : "";
    const supersededReference = supersededBill
      ? formatBillReference(supersededBill)
      : "";
    const correctionVariables: Record<string, string> = supersededBill
      ? {
          DOCUMENT_KIND: BILL_DOCUMENT_INFO[document].label,
          SUPERSEDED_INVOICE_NUMBER: supersededReference,
          REASON: bill.correctionReason ?? "",
          PAYMENT_NOTE: correctionPaymentNote(
            bill,
            paymentMethod,
            supersededReference,
          ),
          // Resend templates have no conditionals: one pre-composed line the
          // template prints verbatim — empty (an invisible paragraph) for a
          // single-document correction.
          CORRECTION_DETAILS: [
            correctedDocuments && `Korrigierte Belege: ${correctedDocuments}`,
            cancelledDocuments && `Stornierte Belege: ${cancelledDocuments}`,
          ]
            .filter(Boolean)
            .join(" · "),
        }
      : {};
    const extraAttachments = await Promise.all(
      attachedBills.map(async (a) => ({
        path: await downloadUrlFor(bucket.file(a.bill.storagePath!), {
          action: "read",
          expires: Date.now() + 24 * 3600 * 1000,
        }),
        filename: billFileName(billDocumentOf(a.bill), formatBillReference(a.bill), "-"),
      })),
    );

    // Resolved inside the try so a misconfiguration (unset template env,
    // missing variable) goes through the catch block — lock released,
    // operations_log written, returns false — instead of throwing past
    // trySendEmail and blocking downstream onBillUpdate work (membership
    // activation).
    // The per-checkout mails word a membership or badge purchase differently
    // from a visit (issue #660); the others have no such dimension.
    const dims =
      mail === "bill-invoice" ||
      mail === "bill-receipt" ||
      mail === "bill-paid-beleg" ||
      mail === "bill-beleg" ||
      mail === "bill-free"
        ? { kind: await loadBillKind(bill) }
        : {};
    const template = templateRef(
      mail,
      dims as never,
      contractVariables(mail, {
        RECIPIENT_NAME: recipientName,
        CHECKOUT_DATE: checkoutDate,
        INVOICE_NUMBER: invoiceNumber,
        AMOUNT: bill.amount.toFixed(2),
        CURRENCY: bill.currency,
        KASSE_EMAIL: kasseEmail.value(),
        // A Wallee payment names what was paid with ("Visa"), like the
        // Quittung does (BIL-11), and only the place when Wallee didn't say.
        PAYMENT_LABEL:
          bill.walleeTransactionId != null
            ? bill.walleePaymentBrand ||
              (bill.paidVia === "wallee_web" ? "Karte/TWINT" : "Zahlterminal")
            : paymentMethod ? PAYMENT_METHOD_INFO[paymentMethod].label : "",
        ...correctionVariables,
      }),
    );

    // Lazy import: same rationale as build_invoice_pdf above.
    const { Resend } = await import("resend");
    const resend = new Resend(resendApiKey.value());
    const { error } = await resend.emails.send({
      from: resendFromEmail.value(),
      to: recipientEmail,
      template,
      attachments: [
        {
          path: signedUrl,
          filename: billFileName(document, invoiceNumber, "-"),
        },
        ...extraAttachments,
      ],
    });

    if (error) {
      throw new Error(JSON.stringify(error));
    }

    logger.info(`Invoice email sent for bill ${billId} to ${recipientEmail}`);
    return true;
  } catch (error) {
    // Release lock on failure
    await billRef.update({ emailSentAt: null });
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Email send failed for bill ${billId}`, { error: message });
    await logOperationError("bills", billId, "email_send", message);
    return false;
  }
}

/**
 * Visit, membership or purchase across all checkouts of a bill (issue
 * #660). A checkout doc that has gone missing counts as a visit — the
 * wording every bill had before.
 */
async function loadBillKind(bill: BillEntity): Promise<CheckoutKind> {
  const membershipCatalogId = await loadMembershipCatalogId(getFirestore());
  const kinds = await Promise.all(
    bill.checkouts.map(async (ref) => {
      const [snap, items] = await Promise.all([ref.get(), ref.collection("items").get()]);
      const checkout = snap.data() as CheckoutEntity | undefined;
      return classifyCheckoutKind({
        usageType: checkout?.usageType ?? "regular",
        items: items.docs.map((d) => d.data() as CheckoutItemEntity),
        membershipCatalogId,
      });
    }),
  );
  return classifyBillKind(kinds);
}

/**
 * What the customer has to do about money after a correction (ADR-0042).
 * Composed here because Resend templates have no conditionals and the
 * answer depends on the document: a payable Rechnung / Sammelrechnung ships
 * a new QR slip, a Quittung was already paid during the checkout, a Beleg
 * rides on the
 * next Sammelrechnung, a zero-amount re-issue needs nothing.
 */
function correctionPaymentNote(
  bill: BillEntity,
  paymentMethod: PaymentMethod | null,
  supersededReference: string,
): string {
  if (bill.paidVia === "free") return "Für diese Korrektur ist nichts zu bezahlen.";
  if (isCollectedBeleg(bill)) {
    return "Der Betrag wird über deine nächste Sammelrechnung abgerechnet.";
  }
  if (paymentMethod && PAYMENT_METHOD_INFO[paymentMethod].paidDuringCheckout) {
    return `Du hast per ${PAYMENT_METHOD_INFO[paymentMethod].label} bereits bezahlt — eine allfällige Differenz zum ursprünglichen Betrag klären wir direkt mit dir.`;
  }
  return (
    "Der neue QR-Einzahlungsschein liegt der PDF bei. Bitte nur noch diesen verwenden — " +
    `der Einzahlungsschein zu ${supersededReference} ist ungültig.`
  );
}

/** Same idea for a pure cancellation: what happens to money already in flight. */
function cancellationPaymentNote(
  bill: BillEntity,
  paymentMethod: PaymentMethod | null,
): string {
  if (isCollectedBeleg(bill)) {
    return "Der Betrag wird nicht auf deine Sammelrechnung übernommen.";
  }
  if (paymentMethod && PAYMENT_METHOD_INFO[paymentMethod].paidDuringCheckout) {
    return `Du hast per ${PAYMENT_METHOD_INFO[paymentMethod].label} bereits bezahlt — wir erstatten dir den Betrag.`;
  }
  return (
    "Ein früher zugestellter QR-Einzahlungsschein zu dieser Nummer ist ungültig — bitte nicht mehr " +
    "verwenden. Falls du bereits bezahlt hast, erstatten wir dir den Betrag."
  );
}

async function loadSupersededBill(bill: BillEntity): Promise<BillEntity | null> {
  if (!bill.supersedesBillRef) return null;
  const snap = await bill.supersedesBillRef.get();
  return (snap.data() as BillEntity | undefined) ?? null;
}

/** The replacement Belege listed on a Sammelrechnung revision (ADR-0042). */
async function loadCorrectedBills(
  bill: BillEntity,
  billId: string,
): Promise<Array<{ id: string; bill: BillEntity }>> {
  if (!bill.correctedBillRefs?.length) return [];
  const snaps = await Promise.all(bill.correctedBillRefs.map((ref) => ref.get()));
  const out: Array<{ id: string; bill: BillEntity }> = [];
  for (const snap of snaps) {
    const data = snap.data() as BillEntity | undefined;
    if (!data) {
      logger.warn(`Bill ${billId}: corrected Beleg ${snap.ref.path} is missing, skipping attachment`);
      continue;
    }
    out.push({ id: snap.id, bill: data });
  }
  return out;
}

/**
 * Belege cancelled *without* a replacement in the commit that superseded
 * `previousAggregateRef`. Active Belege were re-pointed at the revision in
 * that commit, so the ones still pointing at the old aggregate are exactly
 * that commit's cancellations; those with a `supersededByBillRef` were
 * replaced and are already listed via `correctedBillRefs`.
 */
async function cancelledWithoutReplacement(
  previousAggregateRef: DocumentReference,
): Promise<string[]> {
  const snap = await getFirestore()
    .collection("bills")
    .where("aggregatedIntoBillRef", "==", previousAggregateRef)
    .get();
  return snap.docs
    .map((d) => d.data() as BillEntity)
    .filter((b) => b.cancelledAt && !b.supersededByBillRef)
    .map((b) => formatBillReference(b));
}

/**
 * "Rechnung storniert" notice for a pure cancellation (ADR-0042): no
 * replacement, no attachment. Same optimistic-lock convention as
 * `trySendEmail` (`cancellationNoticeSentAt`). Returns true when sent or
 * when there is nothing to send: the customer never received the original
 * (`emailSentAt` null), or a correction / revision mail covers the
 * cancellation (`supersededByBillRef` set). Called inline by the correction
 * callable and retried by `retryBillProcessing`.
 */
export async function trySendCancellationNotice(billId: string): Promise<boolean> {
  if (process.env.FUNCTIONS_EMULATOR === "true") {
    logger.info(`Emulator: skipping cancellation notice for bill ${billId}`);
    return true;
  }

  const db = getFirestore();
  const billRef = db.collection("bills").doc(billId);
  const billDoc = await billRef.get();
  if (!billDoc.exists) return false;
  const bill = billDoc.data() as BillEntity;

  if (!bill.cancelledAt) return false;
  if (bill.supersededByBillRef) return true;
  if (!bill.emailSentAt) return true;
  if (bill.cancellationNoticeSentAt) return false;

  if (bill.checkouts.length === 0) return false;
  const checkoutDoc = await bill.checkouts[0].get();
  if (!checkoutDoc.exists) return false;
  const checkout = checkoutDoc.data() as CheckoutEntity;
  const recipientEmail = await resolveBillRecipientEmail(checkout);
  if (!recipientEmail) {
    logger.warn(`Bill ${billId}: no recipient email for cancellation notice, skipping`);
    return true;
  }

  await billRef.update({ cancellationNoticeSentAt: Timestamp.now() });

  try {
    const { Resend } = await import("resend");
    const resend = new Resend(resendApiKey.value());
    const { error } = await resend.emails.send({
      from: resendFromEmail.value(),
      to: recipientEmail,
      template: templateRef("bill-cancellation", {}, {
        RECIPIENT_NAME: checkout.persons[0]?.name ?? "Kunde",
        INVOICE_NUMBER: formatBillReference(bill),
        DOCUMENT_KIND: BILL_DOCUMENT_INFO[billDocumentOf(bill, checkout.paymentMethod)].label,
        REASON: bill.cancellationReason ?? "",
        PAYMENT_NOTE: cancellationPaymentNote(
          bill,
          billPaymentMethodOf(bill, checkout.paymentMethod),
        ),
        AMOUNT: bill.amount.toFixed(2),
        CURRENCY: bill.currency,
        KASSE_EMAIL: kasseEmail.value(),
      }),
    });
    if (error) {
      throw new Error(JSON.stringify(error));
    }
    logger.info(`Cancellation notice sent for bill ${billId} to ${recipientEmail}`);
    return true;
  } catch (error) {
    await billRef.update({ cancellationNoticeSentAt: null });
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Cancellation notice failed for bill ${billId}`, { error: message });
    await logOperationError("bills", billId, "cancellation_notice", message);
    return false;
  }
}

// --- Triggers ---

/**
 * True for a bill the checkout close minted already committed (issue
 * #750): a confirmed QR-Rechnung, a Sammelrechnung Beleg, or a terminal
 * payment Wallee confirmed. Such a bill
 * never sees the null → set ack transition `onBillUpdate` watches, so
 * `onBillCreate` runs the commit side effects instead. A renewal invoice
 * is minted committed by the renewal invoicer (MEM-24) and qualifies too.
 * Every other bill born committed takes another path: a CHF 0 checkout's
 * Beleg (`isFreeCheckoutBeleg`), the monthly run's Sammelrechnung (auto
 * ack, mailed by the run) and corrected re-issues (`supersedesBillRef`,
 * mailed by the correction).
 *
 * Exported for unit testing.
 */
export function isCommittedAtClose(bill: BillEntity): boolean {
  if (bill.supersedesBillRef) return false;
  if (bill.paidVia === "free") return false;
  const source = bill.source ?? "checkout";
  // A renewal bill minted before #757 waited unacked for the overnight
  // job; only one born acked is committed here.
  if (source === "membership-renewal") return !!bill.paymentMethodConfirmationTime;
  if (source !== "checkout") return false;
  if (isCollectedBeleg(bill)) return !bill.aggregatedIntoBillRef;
  // "terminal", "online": the settlement closed the checkout on a payment
  // Wallee confirmed and minted the bill paid and committed in one go
  // (ADR-0051, ADR-0056).
  return (
    bill.paymentMethodConfirmationSource === "user" ||
    bill.paymentMethodConfirmationSource === "terminal" ||
    bill.paymentMethodConfirmationSource === "online"
  );
}

/**
 * The Beleg of a checkout totalling CHF 0 (BIL-8): closed and acked in one
 * go, so `onBillCreate` renders and mails it (BIL-26, #790). Not a commit
 * in `runCommitSideEffects`' sense — membership activation keeps its paid
 * paths, as before the mail existed.
 *
 * Exported for unit testing.
 */
export function isFreeCheckoutBeleg(bill: BillEntity): boolean {
  return (
    bill.paidVia === "free" &&
    !bill.supersedesBillRef &&
    (bill.source ?? "checkout") === "checkout"
  );
}

/**
 * What follows a bill's commit, wherever it happened: the PDF for the
 * committed method, the mail, and — for a real invoice — membership
 * activation (a Beleg's waits for the monthly run).
 *
 * Mail and membership are independent: a Resend outage or template
 * misconfiguration must not block the membership. trySendEmail swallows
 * its own failures, but a thrown exception is still possible — log it and
 * continue. Membership activation propagates its error, which fails the
 * invocation — the triggers are not declared `retry: true` and the hourly
 * `retryBillProcessing` sweep covers only PDF and mail, so a failed
 * activation is not retried today (follow-up issue). Every step is
 * idempotent (pdf/email locks, the `paymentCheckouts` check), so a retry
 * would be safe.
 */
async function runCommitSideEffects(
  billId: string,
  bill: BillEntity,
  options: { regeneratePdf: boolean },
): Promise<void> {
  const isBeleg = isCollectedBeleg(bill);
  try {
    await tryGeneratePdf(billId, { force: options.regeneratePdf });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      `runCommitSideEffects: PDF generation threw for bill ${billId}, continuing with the existing PDF`,
      { error: message },
    );
  }
  try {
    await trySendEmail(billId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(
      `runCommitSideEffects: trySendEmail threw for bill ${billId}, continuing`,
      { error: message },
    );
  }
  if (!isBeleg) {
    await processMembershipForAckedBill(billId);
  }
}

/**
 * Fast path: when a bill is created, generate the PDF so it (and the
 * SCOR reference) is ready by the time the person needs it. A bill the
 * close minted committed (`isCommittedAtClose`) also gets its mail and
 * membership activation here, a CHF 0 checkout's Beleg its mail; any other
 * bill waits for its commit (see `handleBillUpdated`).
 *
 * Exported for integration testing — the trigger wrapper doesn't run in
 * the emulator harness.
 */
export async function handleBillCreated(
  billId: string,
  bill: BillEntity,
): Promise<void> {
  if (isCommittedAtClose(bill)) {
    // The checkout carries its method from the same transaction, so the
    // first PDF is already the committed document — no regeneration.
    await runCommitSideEffects(billId, bill, { regeneratePdf: false });
    return;
  }
  const pdfOk = await tryGeneratePdf(billId);
  if (pdfOk && isFreeCheckoutBeleg(bill)) await trySendEmail(billId);
}

/**
 * A bill committed after its creation — the ack stamp flips from null to
 * set (the repeat close of a legacy unconfirmed bill, or an ops repair) or
 * the bill becomes a Beleg for the Sammelrechnung (issue #245/#405), which
 * carries no stamp. The PDF was built before the method was known, so it is
 * regenerated: a Beleg is titled "Beleg", and a method paid during the
 * checkout or the Sammelrechnung must not carry the QR slip (#251). A
 * backfill that only adds the ADR-0052 fields to a legacy bill is neither
 * transition.
 *
 * Exported for integration testing.
 */
export async function handleBillUpdated(
  billId: string,
  before: BillEntity,
  after: BillEntity,
): Promise<void> {
  const afterIsBeleg = isCollectedBeleg(after);
  const becameBeleg = !isCollectedBeleg(before) && afterIsBeleg;
  // Defensive: Belege never carry an ack stamp, but if one ever lands
  // (manual ops repair?) we still skip the side effects.
  const becameAcked =
    !before.paymentMethodConfirmationTime &&
    !!after.paymentMethodConfirmationTime &&
    !afterIsBeleg;
  if (!becameBeleg && !becameAcked) return;

  await runCommitSideEffects(billId, after, { regeneratePdf: true });
}

export const onBillCreate = onDocumentCreated(
  {
    document: "bills/{billId}",
    timeoutSeconds: 120,
    // PDF generation builds the full invoice Buffer in memory (pdfkit +
    // swissqrbill); 256 MiB is tight for non-trivial invoices.
    memory: "512MiB",
    secrets: [resendApiKey],
  },
  async (event) => {
    const billId = event.params.billId;
    const bill = event.data?.data() as BillEntity | undefined;
    if (!bill) {
      logger.error(`onBillCreate: no data for bill ${billId}`);
      return;
    }
    await handleBillCreated(billId, bill);
  },
);

export const onBillUpdate = onDocumentUpdated(
  {
    document: "bills/{billId}",
    timeoutSeconds: 120,
    memory: "512MiB",
    secrets: [resendApiKey],
  },
  async (event) => {
    const billId = event.params.billId;
    const before = event.data?.before.data() as BillEntity | undefined;
    const after = event.data?.after.data() as BillEntity | undefined;
    if (!before || !after) return;
    await handleBillUpdated(billId, before, after);
  },
);

/**
 * Retry gate for the hourly email sweep. An email is due once the bill is
 * committed: a real invoice carries a payment-method ack stamp (#251); a
 * Beleg for the Sammelrechnung is committed without that stamp,
 * but still emails a visit receipt (#405). Not due once sent, or once
 * `trySendEmail` has established there is nobody to mail (#651) — without
 * that last term the sweep re-logged "no recipient" 24× per guest bill.
 * `trySendEmail` re-checks everything; this only decides whether to call it.
 *
 * Exported for unit testing.
 */
export function isEmailRetryDue(bill: BillEntity): boolean {
  const committed =
    isCollectedBeleg(bill) || !!bill.paymentMethodConfirmationTime;
  // A CHF 0 bill is acked at creation, but only a checkout's Beleg and a
  // correction are mailed (`trySendEmail`); don't sweep the others hourly.
  const mailed =
    bill.paidVia !== "free" || !!bill.supersedesBillRef || isFreeCheckoutBeleg(bill);
  return committed && mailed && !bill.emailSentAt && !bill.emailSkippedReason;
}

/**
 * Scheduled retry: pick up bills where PDF generation or email sending
 * failed. This is only the fallback for the trigger-driven path —
 * `onBillCreate`/`onBillUpdate` do the immediate PDF/email work — so a
 * ≤1h retry latency for an already-failed send is acceptable. Hourly,
 * processes bills created in the last 24h.
 */
export const retryBillProcessing = onSchedule(
  {
    schedule: "every 60 minutes",
    secrets: [resendApiKey],
    timeoutSeconds: 120,
    // Same as onBillCreate — runs tryGeneratePdf which loads pdfkit.
    memory: "512MiB",
  },
  async () => {
    const db = getFirestore();
    const cutoff = Timestamp.fromMillis(Date.now() - 24 * 3600 * 1000);

    const recentBills = await db
      .collection("bills")
      .where("created", ">", cutoff)
      .get();

    let pdfRetries = 0;
    let emailRetries = 0;

    for (const doc of recentBills.docs) {
      const bill = doc.data() as BillEntity;
      const billId = doc.id;

      // See isEmailRetryDue for the commit / sent / no-recipient terms. A
      // CHF 0 bill is acked at creation, so its mail is retried like any.
      const emailDue = isEmailRetryDue(bill);

      // Needs PDF: no storagePath, no active lock (or stale lock)
      if (!bill.storagePath) {
        const isLocked = bill.pdfGeneratedAt &&
          Date.now() - bill.pdfGeneratedAt.toMillis() < STALE_LOCK_MS;
        if (!isLocked) {
          pdfRetries++;
          const pdfOk = await tryGeneratePdf(billId);
          // Email retry is gated on commit; if not yet committed, the
          // cron / next ack click triggers the send via onBillUpdate.
          if (pdfOk && emailDue) {
            emailRetries++;
            await trySendEmail(billId);
          }
        }
        continue;
      }

      // PDF exists but email not sent — same gate.
      if (emailDue) {
        emailRetries++;
        await trySendEmail(billId);
      }
    }

    // Cancellation notices (ADR-0042): the correction callable sends inline;
    // this retries the ones that failed. Same 24 h window, keyed on the
    // cancellation instead of creation (single-field range, no index).
    const recentlyCancelled = await db
      .collection("bills")
      .where("cancelledAt", ">", cutoff)
      .get();
    let noticeRetries = 0;
    for (const doc of recentlyCancelled.docs) {
      const bill = doc.data() as BillEntity;
      if (bill.cancellationNoticeSentAt || bill.supersededByBillRef || !bill.emailSentAt) {
        continue;
      }
      noticeRetries++;
      await trySendCancellationNotice(doc.id);
    }

    if (pdfRetries > 0 || emailRetries > 0 || noticeRetries > 0) {
      logger.info(
        `Bill retry: ${pdfRetries} PDF, ${emailRetries} email, ${noticeRetries} cancellation-notice attempts`,
      );
    }
  },
);
