// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Full-seam deliverable collector for generated Storage PDFs and outbound
 * `EMAIL_CONTRACT` transactional emails (ADR-0059).
 *
 * Pulls the actual generated PDF from the live Firebase Storage emulator,
 * renders all PDF pages to PNG via `pdf-to-img`, computes the exact
 * `EMAIL_CONTRACT` payload from Firestore state, and optionally renders a
 * self-contained visual email preview card to PNG via Playwright so both
 * humans, video takes, and `visual-reviewer` inspect email payloads visually.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { Browser } from "@playwright/test";
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import {
  BILL_DOCUMENT_INFO,
  EMAIL_CONTRACT,
  PAYMENT_METHOD_INFO,
  billDocumentOf,
  billMail,
  billMailFor,
  billPaymentMethodOf,
  classifyBillKind,
  classifyCheckoutKind,
  isCollectedBeleg,
  templateAlias,
  type BillDocumentFields,
  type BillDocumentType,
  type CheckoutKind,
  type MailName,
  type PaymentMethod,
} from "@oww/shared";
import { renderMailCard } from "./report-parts.ts";
import { MAIL_CARD_CSS, REPORT_TOKENS_CSS } from "./report-theme.ts";
import type {
  DossierBillArtifact,
  DossierMailPreview,
  DossierUiStep,
} from "./types.ts";

export const VERIFY_PROJECT_ID = "oww-maco";
const LOOPBACK_EMULATOR_HOST_RE = /^(127\.0\.0\.1|localhost):\d+$/;

export function assertLoopbackEmulatorEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of [
    "FIRESTORE_EMULATOR_HOST",
    "FIREBASE_AUTH_EMULATOR_HOST",
    "FIREBASE_STORAGE_EMULATOR_HOST",
  ] as const) {
    const value = env[key] ?? "";
    if (!LOOPBACK_EMULATOR_HOST_RE.test(value)) {
      throw new Error(
        `Refusing to initialize verification Admin SDK against non-loopback host: ${key}="${value}" (expected 127.0.0.1:<port> or localhost:<port>)`,
      );
    }
  }
}

export function ensureVerificationAdminApp(): App {
  const fsPort = process.env.EMULATOR_FIRESTORE_PORT ?? "8180";
  const authPort = process.env.EMULATOR_AUTH_PORT ?? "9199";
  const storagePort = process.env.EMULATOR_STORAGE_PORT ?? "9299";
  process.env.FIRESTORE_EMULATOR_HOST ||= `127.0.0.1:${fsPort}`;
  process.env.FIREBASE_AUTH_EMULATOR_HOST ||= `127.0.0.1:${authPort}`;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ||= `127.0.0.1:${storagePort}`;

  assertLoopbackEmulatorEnv(process.env);

  return getApps().length > 0
    ? getApps()[0]
    : initializeApp({
        projectId: VERIFY_PROJECT_ID,
        storageBucket: `${VERIFY_PROJECT_ID}.firebasestorage.app`,
      });
}

export function getVerificationFirestore(): Firestore {
  return getFirestore(ensureVerificationAdminApp());
}

export function getVerificationAuth(): Auth {
  return getAuth(ensureVerificationAdminApp());
}

export function formatBillRef(
  referenceNumber: number,
  document: BillDocumentType,
): string {
  const prefix = BILL_DOCUMENT_INFO[document].prefix;
  const base = Math.floor(referenceNumber / 10);
  const rev = referenceNumber % 10;
  const padded = String(base).padStart(6, "0");
  return rev > 0 ? `${prefix}-${padded}-${rev}` : `${prefix}-${padded}`;
}

export function ensureDossierDir(outDir?: string): string {
  const dir = resolve(
    outDir ??
      process.env.DOSSIER_DOMAIN_DIR ??
      process.env.BILLING_DOSSIER_DIR ??
      ".dossier/billing",
  );
  mkdirSync(join(dir, "assets"), { recursive: true });
  return dir;
}

export async function downloadStoragePdf(storagePath: string): Promise<Buffer> {
  ensureVerificationAdminApp();
  const storage = getStorage();
  const candidates = [
    `${VERIFY_PROJECT_ID}.firebasestorage.app`,
    `${VERIFY_PROJECT_ID}.appspot.com`,
    "default-bucket",
  ];
  for (const bucketName of candidates) {
    try {
      const file = storage.bucket(bucketName).file(storagePath);
      const [exists] = await file.exists();
      if (exists) {
        const [buf] = await file.download();
        return buf;
      }
    } catch {
      // Try next bucket candidate.
    }
  }
  throw new Error(`PDF ${storagePath} not found in Storage emulator buckets`);
}

export async function renderPdfBufferToPngFiles(
  pdfBuffer: Buffer,
  outDir: string,
  prefix: string,
): Promise<string[]> {
  mkdirSync(join(outDir, "assets"), { recursive: true });
  const functionsReq = createRequire(
    resolve(import.meta.dirname, "../../functions/package.json"),
  );
  const pdfToImgPath = functionsReq.resolve("pdf-to-img");
  const { pdf } = (await import(pdfToImgPath)) as {
    pdf: (buf: Buffer, opts: { scale: number }) => AsyncIterable<Buffer>;
  };

  const files: string[] = [];
  let pageNum = 1;
  for await (const pagePng of await pdf(pdfBuffer, { scale: 1.5 })) {
    const rel = `assets/${prefix}-p${pageNum}.png`;
    writeFileSync(join(outDir, rel), pagePng);
    files.push(rel);
    pageNum++;
  }
  return files;
}

export function formatZurichCheckoutDate(date: Date): string {
  const tz = process.env.WORKSHOP_TIMEZONE || "Europe/Zurich";
  const parts = new Intl.DateTimeFormat("de-CH", {
    timeZone: tz,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")}.${get("month")}.${get("year")}`;
}

function correctionPaymentNote(
  bill: BillDocumentFields & { paidVia?: string | null },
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

export interface ComputeBillEmailInput {
  expectMail: boolean;
  recipientEmail: string;
  recipientName: string;
  checkoutDate: string;
  checkoutKind: CheckoutKind;
  document: BillDocumentType;
  method: PaymentMethod | null;
  reference: string;
  amount: number;
  currency: string;
  paidVia?: string | null;
  source?: string | null;
  cancelledAt?: unknown;
  emailSkippedReason?: string | null;
  hasSupersedesBillRef: boolean;
  hasAggregatedIntoBillRef: boolean;
  supersededReference?: string;
  correctionReason?: string | null;
  walleeTransactionId?: number | null;
  walleePaymentBrand?: string | null;
  correctedBills?: Array<{ document: BillDocumentType; reference: string }>;
  cancelledBelegReferences?: string[];
  kasseEmail?: string;
}

export function computeBillEmailContractPreview(
  input: ComputeBillEmailInput,
): { mailName: MailName; mail: DossierMailPreview } | null {
  const {
    expectMail,
    recipientEmail,
    recipientName,
    checkoutDate,
    checkoutKind,
    document,
    method,
    reference,
    amount,
    currency,
    paidVia = null,
    source = "checkout",
    cancelledAt = null,
    emailSkippedReason = null,
    hasSupersedesBillRef,
    hasAggregatedIntoBillRef,
    supersededReference = "",
    correctionReason = "",
    walleeTransactionId = null,
    walleePaymentBrand = null,
    correctedBills = [],
    cancelledBelegReferences = [],
    kasseEmail = process.env.KASSE_EMAIL?.trim() || "kasse@test.localhost",
  } = input;

  if (!expectMail || !recipientEmail || cancelledAt || emailSkippedReason) {
    return null;
  }
  if (source === "membership-renewal" && amount === 0) {
    return null;
  }
  if (document === "sammelrechnung" && amount === 0) {
    return null;
  }
  if (hasSupersedesBillRef && hasAggregatedIntoBillRef && document === "beleg") {
    return null;
  }
  if (
    paidVia === "free" &&
    !hasSupersedesBillRef &&
    (source ?? "checkout") !== "checkout"
  ) {
    return null;
  }

  const choice = paidVia === "free" ? "free" : method;
  const mailName: MailName = hasSupersedesBillRef
    ? "bill-correction"
    : source === "membership-renewal"
      ? "membership-renewal"
      : billMail(billMailFor(document, choice));

  const spec = EMAIL_CONTRACT[mailName];
  const hasKindDim = "kind" in spec.dims;
  const alias = templateAlias(
    "test",
    mailName,
    (hasKindDim ? { kind: checkoutKind } : {}) as never,
  );

  const docInfo = BILL_DOCUMENT_INFO[document];
  const amountChf = `${currency} ${amount.toFixed(2)}`;
  const paymentLabel =
    walleeTransactionId != null
      ? walleePaymentBrand ||
        (paidVia === "wallee_web" ? "Karte/TWINT" : "Zahlterminal")
      : method
        ? PAYMENT_METHOD_INFO[method].label
        : "";

  const correctedDocuments = correctedBills.map((b) => b.reference).join(", ");
  const cancelledDocuments = cancelledBelegReferences.join(", ");
  const correctionDetails = [
    correctedDocuments && `Korrigierte Belege: ${correctedDocuments}`,
    cancelledDocuments && `Stornierte Belege: ${cancelledDocuments}`,
  ]
    .filter(Boolean)
    .join(" · ");

  const paymentNote = hasSupersedesBillRef
    ? correctionPaymentNote(
        { document, paymentMethod: method, paidVia },
        method,
        supersededReference,
      )
    : "";

  const candidateValues: Record<string, string> = {
    RECIPIENT_NAME: recipientName,
    CHECKOUT_DATE: checkoutDate,
    INVOICE_NUMBER: reference,
    AMOUNT: amount.toFixed(2),
    CURRENCY: currency,
    KASSE_EMAIL: kasseEmail,
    PAYMENT_LABEL: paymentLabel,
    DOCUMENT_KIND: docInfo.label,
    SUPERSEDED_INVOICE_NUMBER: supersededReference,
    REASON: correctionReason ?? "",
    PAYMENT_NOTE: paymentNote,
    CORRECTION_DETAILS: correctionDetails,
  };

  const variables: Record<string, string> = {};
  for (const key of spec.variables) {
    variables[key] = candidateValues[key] ?? "";
  }

  const subjectSummary = hasSupersedesBillRef
    ? `Korrigierte ${docInfo.label} ${reference} (ersetzt ${supersededReference}) — ${amountChf}`
    : mailName === "membership-renewal"
      ? `Mitgliedschaftsverlängerung ${reference} — ${amountChf}`
      : mailName === "bill-free"
        ? `Dein Beleg ${reference} (kostenlos) — ${amountChf}`
        : document === "quittung"
          ? `Quittung ${reference} (${paymentLabel || "bezahlt"}) — ${amountChf}`
          : document === "sammelrechnung"
            ? `Deine Sammelrechnung ${reference} — ${amountChf}`
            : document === "beleg"
              ? `Dein Beleg ${reference} (${
                  method && PAYMENT_METHOD_INFO[method].isAggregated
                    ? "vorgemerkt für Sammelrechnung"
                    : paymentLabel || "Beleg"
                }) — ${amountChf}`
              : `Deine Rechnung ${reference} — ${amountChf}`;

  const attachments = [
    `${docInfo.label}-${reference}.pdf`,
    ...correctedBills.map(
      (b) => `${BILL_DOCUMENT_INFO[b.document].label}-${b.reference}.pdf`,
    ),
  ];

  return {
    mailName,
    mail: {
      to: recipientEmail,
      templateAlias: alias,
      subjectSummary,
      attachments,
      variables,
    },
  };
}

/** The page behind the email card picture: the reports' own card on a white ground. */
export function buildMailCardHtml(mail: DossierMailPreview): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>${REPORT_TOKENS_CSS}${MAIL_CARD_CSS}body{padding:20px}.mail{max-width:680px}</style>
</head>
<body>${renderMailCard(mail, ' id="mail-card"')}</body>
</html>`;
}

export async function renderMailPreviewToPng(
  browser: Browser,
  mail: DossierMailPreview,
  outDir: string,
  safeBillId: string,
): Promise<string> {
  mkdirSync(join(outDir, "assets"), { recursive: true });
  const rel = `assets/mail-${safeBillId}.png`;
  const context = await browser.newContext({
    viewport: { width: 720, height: 600 },
    deviceScaleFactor: 2,
  });
  try {
    const page = await context.newPage();
    await page.setContent(buildMailCardHtml(mail), { waitUntil: "load" });
    const card = page.locator("#mail-card");
    await card.screenshot({ path: join(outDir, rel) });
  } finally {
    await context.close();
  }
  return rel;
}

export async function recordUiStep(
  page: { screenshot: (opts: Record<string, unknown>) => Promise<Buffer> },
  journeyId: string,
  steps: DossierUiStep[],
  title: string,
  caption: string,
  outDir?: string,
): Promise<DossierUiStep> {
  const dir = ensureDossierDir(outDir);
  const index = steps.length + 1;
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 32);
  const rel = `assets/${journeyId.toLowerCase()}-${String(index).padStart(2, "0")}-${slug || "step"}.png`;
  await page.screenshot({
    path: join(dir, rel),
    fullPage: false,
    animations: "disabled",
    caret: "hide",
  });
  const entry: DossierUiStep = { index, title, caption, imageFile: rel };
  steps.push(entry);
  return entry;
}

export async function collectBillDeliverable(
  billId: string,
  label: string,
  opts: { outDir?: string; expectMail?: boolean; browser?: Browser } = {},
): Promise<DossierBillArtifact> {
  const dir = ensureDossierDir(opts.outDir);
  const db = getVerificationFirestore();
  const expectMail = opts.expectMail ?? true;
  const safeBillId = billId.replace(/[^a-zA-Z0-9_-]/g, "");

  // Poll up to 15s for the `onBillCreate` Cloud Function trigger in the
  // Functions emulator to finish rendering and saving `storagePath`.
  let billData: Record<string, any> | undefined;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const snap = await db.collection("bills").doc(billId).get();
    billData = snap.data();
    if (billData?.storagePath) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!billData?.storagePath) {
    throw new Error(`Timed out waiting for onBillCreate PDF on bill ${billId}`);
  }

  const pdfBuffer = await downloadStoragePdf(billData.storagePath);
  const pdfPageFiles = await renderPdfBufferToPngFiles(
    pdfBuffer,
    dir,
    `pdf-${safeBillId}`,
  );

  // Load primary checkout + recipient to reconstruct exact EMAIL_CONTRACT mail.
  const checkoutsArr = Array.isArray(billData.checkouts) ? billData.checkouts : [];
  let firstCheckout: Record<string, any> | undefined;
  if (checkoutsArr.length > 0) {
    const coSnap = await checkoutsArr[0].get();
    firstCheckout = coSnap.data();
  }
  let recipientEmail = "";
  let recipientName = firstCheckout?.persons?.[0]?.name ?? "";
  const holderRef = firstCheckout?.userId ?? billData.userId;
  if (holderRef && typeof holderRef.get === "function") {
    const uSnap = await holderRef.get();
    const u = uSnap.data();
    recipientEmail = u?.email ?? "";
    if (!recipientName && (u?.firstName || u?.lastName)) {
      recipientName = `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim();
    }
  }
  if (!recipientName) {
    recipientName = "Kunde";
  }
  if (!recipientEmail) {
    recipientEmail =
      firstCheckout?.guestEmail ?? firstCheckout?.persons?.[0]?.email ?? "";
  }

  const method = billPaymentMethodOf(
    billData as any,
    firstCheckout?.paymentMethod,
  );
  const document = billDocumentOf(
    billData as any,
    firstCheckout?.paymentMethod,
  );
  const docInfo = BILL_DOCUMENT_INFO[document];
  const amountNum = Number(billData.amount ?? 0);
  const currency = String(billData.currency ?? "CHF");
  const reference = formatBillRef(
    Number(billData.referenceNumber ?? 0),
    document,
  );
  const amountChf = `${currency} ${amountNum.toFixed(2)}`;

  // Compute `dims.kind` from checkouts + items + `config/catalog-references`
  // (falling back to "visit" when there are no checkouts).
  let checkoutKind: CheckoutKind = "visit";
  if (checkoutsArr.length > 0) {
    const catRefsSnap = await db.doc("config/catalog-references").get();
    const memRef = catRefsSnap.data()?.membership as
      | { id?: string }
      | string
      | undefined;
    const membershipCatalogId =
      typeof memRef === "string"
        ? memRef.split("/").pop() ?? null
        : memRef?.id ?? null;
    const kinds: CheckoutKind[] = await Promise.all(
      checkoutsArr.map(async (ref: any) => {
        const [coSnap, itemsSnap] = await Promise.all([
          ref.get(),
          ref.collection("items").get(),
        ]);
        const co = coSnap.data() as Record<string, any> | undefined;
        return classifyCheckoutKind({
          usageType: co?.usageType ?? "regular",
          items: itemsSnap.docs.map((d: any) => d.data()),
          membershipCatalogId,
        });
      }),
    );
    checkoutKind = classifyBillKind(kinds);
  }

  let supersededRef = "";
  const cancelledBelegReferences: string[] = [];
  if (billData.supersedesBillRef) {
    const supSnap = await billData.supersedesBillRef.get();
    if (supSnap.exists) {
      const supData = supSnap.data()!;
      supersededRef = formatBillRef(
        Number(supData.referenceNumber ?? 0),
        billDocumentOf(supData as any),
      );
    }
    const cancelledSnap = await db
      .collection("bills")
      .where("aggregatedIntoBillRef", "==", billData.supersedesBillRef)
      .get();
    for (const doc of cancelledSnap.docs) {
      const b = doc.data();
      if (b.cancelledAt && !b.supersededByBillRef) {
        const bDoc = billDocumentOf(b as any);
        cancelledBelegReferences.push(
          formatBillRef(Number(b.referenceNumber ?? 0), bDoc),
        );
      }
    }
  }

  const correctedBills: Array<{ document: BillDocumentType; reference: string }> = [];
  if (Array.isArray(billData.correctedBillRefs) && billData.correctedBillRefs.length > 0) {
    const snaps = await Promise.all(
      billData.correctedBillRefs.map((ref: any) => ref.get()),
    );
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const cData = snap.data()!;
      const cDoc = billDocumentOf(cData as any);
      correctedBills.push({
        document: cDoc,
        reference: formatBillRef(Number(cData.referenceNumber ?? 0), cDoc),
      });
    }
  }

  const rawCheckoutDate: Date =
    firstCheckout?.created?.toDate?.() ??
    billData.created?.toDate?.() ??
    new Date();
  const checkoutDate = formatZurichCheckoutDate(rawCheckoutDate);

  const computed = computeBillEmailContractPreview({
    expectMail,
    recipientEmail,
    recipientName,
    checkoutDate,
    checkoutKind,
    document,
    method,
    reference,
    amount: amountNum,
    currency,
    paidVia: billData.paidVia ?? null,
    source: billData.source ?? "checkout",
    cancelledAt: billData.cancelledAt ?? null,
    emailSkippedReason: billData.emailSkippedReason ?? null,
    hasSupersedesBillRef: !!billData.supersedesBillRef,
    hasAggregatedIntoBillRef: !!billData.aggregatedIntoBillRef,
    supersededReference: supersededRef,
    correctionReason: billData.correctionReason ?? "",
    walleeTransactionId: billData.walleeTransactionId ?? null,
    walleePaymentBrand: billData.walleePaymentBrand ?? null,
    correctedBills,
    cancelledBelegReferences,
  });

  const mail: DossierMailPreview | null = computed ? computed.mail : null;
  if (mail && opts.browser) {
    mail.imageFile = await renderMailPreviewToPng(
      opts.browser,
      mail,
      dir,
      safeBillId,
    );
  }

  return {
    label,
    billId,
    reference,
    document,
    documentLabel: docInfo.label,
    paymentMethod: method,
    paidVia: billData.paidVia ?? null,
    amountChf,
    paid: !!billData.paidAt,
    pdfPageFiles,
    mail,
  };
}
