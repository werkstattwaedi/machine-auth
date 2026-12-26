// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Shared collector & single-file HTML compiler for the Billing Verification
 * Dossier (`npm run dossier:billing`).
 *
 * Pulls the *actual* generated PDFs from the live Firebase Storage emulator,
 * renders every PDF page to PNG via `pdf-to-img`, computes the exact
 * `EMAIL_CONTRACT` outbound mail payload from Firestore state, and bundles UI
 * step screenshots + PDF pages + mail cards into `.dossier/billing/billing-dossier.html`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import {
  BILL_DOCUMENT_INFO,
  PAYMENT_METHOD_INFO,
  billDocumentOf,
  billMail,
  billMailFor,
  billPaymentMethodOf,
  templateAlias,
  type BillDocumentType,
  type PaymentMethod,
} from "@oww/shared";

function formatBillRef(referenceNumber: number, document: BillDocumentType): string {
  const prefix = BILL_DOCUMENT_INFO[document].prefix;
  const base = Math.floor(referenceNumber / 10);
  const rev = referenceNumber % 10;
  const padded = String(base).padStart(6, "0");
  return rev > 0 ? `${prefix}-${padded}-${rev}` : `${prefix}-${padded}`;
}

export interface DossierUiStep {
  index: number;
  title: string;
  caption: string;
  imageFile: string;
}

export interface DossierMailPreview {
  to: string;
  templateAlias: string;
  subjectSummary: string;
  attachments: string[];
  variables: Record<string, string>;
}

export interface DossierBillArtifact {
  label: string;
  billId: string;
  reference: string;
  document: BillDocumentType;
  documentLabel: string;
  paymentMethod: PaymentMethod | null;
  paidVia: string | null;
  amountChf: string;
  paid: boolean;
  pdfPageFiles: string[];
  mail: DossierMailPreview | null;
}

export interface DossierJourneyRecord {
  id: string;
  title: string;
  actorAndChannel: string;
  invariantsCovered: string[];
  summary: string;
  steps: DossierUiStep[];
  deliverables: DossierBillArtifact[];
}

export type DossierVerdictLevel = "OK to deploy" | "OK with remarks" | "NOT OK";

export interface DossierAuditFinding {
  severity: "blocker" | "major" | "minor" | "cosmetic";
  journeyId?: string;
  summary: string;
}

export interface DossierDomainVerdict {
  domainId: string;
  commit: string;
  auditedAt: string;
  verdict: DossierVerdictLevel;
  journeyResults: Array<{ id: string; result: "OK" | "REMARK" | "FAIL"; note: string }>;
  findings: DossierAuditFinding[];
  noticedAlongTheWay: string[];
  notCovered: string[];
}

const PROJECT_ID = "oww-maco";

function ensureAdminApp() {
  const fsPort = process.env.EMULATOR_FIRESTORE_PORT ?? "8180";
  const authPort = process.env.EMULATOR_AUTH_PORT ?? "9199";
  const storagePort = process.env.EMULATOR_STORAGE_PORT ?? "9299";
  process.env.FIRESTORE_EMULATOR_HOST ||= `127.0.0.1:${fsPort}`;
  process.env.FIREBASE_AUTH_EMULATOR_HOST ||= `127.0.0.1:${authPort}`;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST ||= `127.0.0.1:${storagePort}`;

  return getApps().length > 0
    ? getApps()[0]
    : initializeApp({
        projectId: PROJECT_ID,
        storageBucket: `${PROJECT_ID}.firebasestorage.app`,
      });
}

// Pre-initialize default Admin app with storageBucket at module load time so
// E2E helpers (`getAdminFirestore()`) reuse it and in-process `getStorage().bucket()`
// calls inside `runMonthlyBillRun` / `tryGeneratePdf` succeed.
ensureAdminApp();

export function ensureDossierDir(): string {
  const dir = resolve(
    process.env.DOSSIER_DOMAIN_DIR ??
      process.env.BILLING_DOSSIER_DIR ??
      ".dossier/billing",
  );
  mkdirSync(join(dir, "assets"), { recursive: true });
  return dir;
}

function adminDb(): Firestore {
  return getFirestore(ensureAdminApp());
}

export async function downloadStoragePdf(storagePath: string): Promise<Buffer> {
  adminDb();
  const storage = getStorage();
  const candidates = [
    `${PROJECT_ID}.firebasestorage.app`,
    `${PROJECT_ID}.appspot.com`,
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
      // try next bucket candidate
    }
  }
  throw new Error(`PDF ${storagePath} not found in Storage emulator buckets`);
}

export async function renderPdfBufferToPngFiles(
  pdfBuffer: Buffer,
  outDir: string,
  prefix: string,
): Promise<string[]> {
  // Resolve `pdf-to-img` from the `functions` workspace where it is installed.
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

export async function recordUiStep(
  page: { screenshot: (opts: any) => Promise<Buffer> },
  journeyId: string,
  steps: DossierUiStep[],
  title: string,
  caption: string,
): Promise<void> {
  const dir = ensureDossierDir();
  const index = steps.length + 1;
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 32);
  const rel = `assets/${journeyId.toLowerCase()}-${String(index).padStart(2, "0")}-${slug}.png`;
  await page.screenshot({
    path: join(dir, rel),
    fullPage: false,
    animations: "disabled",
    caret: "hide",
  });
  steps.push({ index, title, caption, imageFile: rel });
}

export async function collectBillDeliverable(
  billId: string,
  label: string,
  opts: { expectMail?: boolean } = {},
): Promise<DossierBillArtifact> {
  const dir = ensureDossierDir();
  const db = adminDb();
  const expectMail = opts.expectMail ?? true;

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
    `pdf-${billId.replace(/[^a-zA-Z0-9_-]/g, "")}`,
  );

  // Load primary checkout + recipient to reconstruct exact EMAIL_CONTRACT mail
  let firstCheckout: Record<string, any> | undefined;
  if (Array.isArray(billData.checkouts) && billData.checkouts.length > 0) {
    const coSnap = await billData.checkouts[0].get();
    firstCheckout = coSnap.data();
  }
  let recipientEmail = "";
  let recipientName = firstCheckout?.persons?.[0]?.name ?? "Kundin / Kunde";
  if (billData.userId) {
    const uSnap = await billData.userId.get();
    const u = uSnap.data();
    recipientEmail = u?.email ?? "";
    if (u?.firstName && u?.lastName) recipientName = `${u.firstName} ${u.lastName}`;
  }
  if (!recipientEmail) {
    recipientEmail = firstCheckout?.persons?.[0]?.email ?? "";
  }

  const method = billPaymentMethodOf(billData as any, firstCheckout?.paymentMethod);
  const document = billDocumentOf(billData as any, firstCheckout?.paymentMethod);
  const docInfo = BILL_DOCUMENT_INFO[document];
  const reference = formatBillRef(Number(billData.referenceNumber ?? 0), document);
  const amountChf = `CHF ${Number(billData.amount ?? 0).toFixed(2)}`;

  let mail: DossierMailPreview | null = null;
  if (expectMail && recipientEmail) {
    const isCorrection = !!billData.supersedesBillRef;
    const choice = billData.paidVia === "free" ? "free" : method;
    const mailName = isCorrection
      ? ("bill-correction" as const)
      : (billMail(billMailFor(document, choice)) as any);
    const hasKindDim = [
      "bill-invoice",
      "bill-receipt",
      "bill-paid-beleg",
      "bill-beleg",
      "bill-free",
    ].includes(mailName);
    const alias = templateAlias(
      "test",
      mailName,
      (hasKindDim ? { kind: "visit" } : {}) as never,
    );

    let supersededRef = "";
    if (billData.supersedesBillRef) {
      const supSnap = await billData.supersedesBillRef.get();
      if (supSnap.exists) {
        const supData = supSnap.data()!;
        supersededRef = formatBillRef(
          Number(supData.referenceNumber ?? 0),
          billDocumentOf(supData as any),
        );
      }
    }

    const paymentLabel =
      billData.walleeTransactionId != null
        ? billData.walleePaymentBrand ||
          (billData.paidVia === "wallee_web" ? "Karte/TWINT" : "Zahlterminal")
        : method
          ? PAYMENT_METHOD_INFO[method].label
          : "Kostenlos";

    const variables: Record<string, string> = {
      RECIPIENT_NAME: recipientName,
      INVOICE_NUMBER: reference,
      AMOUNT: Number(billData.amount ?? 0).toFixed(2),
      CURRENCY: billData.currency ?? "CHF",
      ...(paymentLabel ? { PAYMENT_LABEL: paymentLabel } : {}),
      ...(isCorrection
        ? {
            DOCUMENT_KIND: docInfo.label,
            SUPERSEDED_INVOICE_NUMBER: supersededRef,
            REASON: billData.correctionReason ?? "",
          }
        : {}),
    };

    const subjectSummary = isCorrection
      ? `Korrigierte ${docInfo.label} ${reference} (ersetzt ${supersededRef}) — ${amountChf}`
      : document === "quittung"
        ? `Quittung ${reference} (${paymentLabel} bezahlt) — ${amountChf}`
        : document === "sammelrechnung"
          ? `Deine Sammelrechnung ${reference} — ${amountChf}`
          : document === "beleg"
            ? `Dein Beleg ${reference} (vorgemerkt für Sammelrechnung) — ${amountChf}`
            : `Deine Rechnung ${reference} — ${amountChf}`;

    mail = {
      to: recipientEmail,
      templateAlias: alias,
      subjectSummary,
      attachments: [`${docInfo.label}-${reference}.pdf`],
      variables,
    };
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

export function writeSuiteJourneys(
  suiteName: "checkout" | "admin",
  journeys: DossierJourneyRecord[],
): void {
  const dir = ensureDossierDir();
  writeFileSync(
    join(dir, `${suiteName}-journeys.json`),
    JSON.stringify(journeys, null, 2),
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toDataUri(dir: string, relFile: string): string {
  const full = join(dir, relFile);
  if (!existsSync(full)) return "";
  const b64 = readFileSync(full).toString("base64");
  return `data:image/png;base64,${b64}`;
}

export function renderVerdictBannerHtml(verdict: DossierDomainVerdict | null): string {
  if (!verdict) return "";
  const tone =
    verdict.verdict === "OK to deploy"
      ? "border-color:rgba(34,197,94,0.5);background:rgba(34,197,94,0.1);"
      : verdict.verdict === "OK with remarks"
        ? "border-color:rgba(245,158,11,0.5);background:rgba(245,158,11,0.1);"
        : "border-color:rgba(239,68,68,0.6);background:rgba(239,68,68,0.12);";

  const findingsHtml =
    verdict.findings.length > 0
      ? `<div style="margin-top:8px;font-size:12.5px;"><strong>Findings:</strong><ul style="margin:4px 0 0 18px;padding:0;">${verdict.findings
          .map(
            (f) =>
              `<li><code>[${escapeHtml(f.severity)}]</code>${f.journeyId ? ` <strong>${escapeHtml(f.journeyId)}</strong>:` : ""} ${escapeHtml(f.summary)}</li>`,
          )
          .join("")}</ul></div>`
      : "";

  const noticedHtml =
    verdict.noticedAlongTheWay.length > 0
      ? `<div style="margin-top:8px;font-size:12.5px;"><strong>Noticed along the way (is this intended?):</strong><ul style="margin:4px 0 0 18px;padding:0;">${verdict.noticedAlongTheWay
          .map((n) => `<li>${escapeHtml(n)}</li>`)
          .join("")}</ul></div>`
      : "";

  return `
  <div style="border:1px solid;border-radius:10px;padding:12px 16px;margin-bottom:16px;${tone}">
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center;">
      <div style="font-weight:700;font-size:14px;">Pre-Deploy Multimodal Audit Verdict: ${escapeHtml(verdict.verdict)}</div>
      <div style="font-size:12px;color:var(--muted);">Commit <code>${escapeHtml(verdict.commit)}</code> · Audited ${escapeHtml(verdict.auditedAt)}</div>
    </div>
    ${findingsHtml}
    ${noticedHtml}
  </div>`;
}

export function compileBillingDossierHtml(opts: {
  dossierDir: string;
  propertyRuns: number;
  propertyDurationMs?: number;
  gitSha: string;
  domainTitle?: string;
  charterPath?: string;
}): string {
  const {
    dossierDir,
    propertyRuns,
    propertyDurationMs,
    gitSha,
    domainTitle = "Billing & Checkout Settlement",
    charterPath = "docs/domains/billing.md",
  } = opts;
  const checkoutPath = join(dossierDir, "checkout-journeys.json");
  const adminPath = join(dossierDir, "admin-journeys.json");
  const verdictPath = join(dossierDir, "verdict.json");
  const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
    ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
    : null;

  const journeys: DossierJourneyRecord[] = [
    ...(existsSync(checkoutPath)
      ? (JSON.parse(readFileSync(checkoutPath, "utf-8")) as DossierJourneyRecord[])
      : []),
    ...(existsSync(adminPath)
      ? (JSON.parse(readFileSync(adminPath, "utf-8")) as DossierJourneyRecord[])
      : []),
  ];

  const tabsHtml = journeys
    .map(
      (j, idx) => `
      <button onclick="selectTab('${j.id}')" id="tab-${j.id}"
        class="tab-btn ${idx === 0 ? "active" : ""}">
        <span class="jid">${escapeHtml(j.id)}</span>
        <span>${escapeHtml(j.title)}</span>
      </button>`,
    )
    .join("\n");

  const panelsHtml = journeys
    .map((j, idx) => {
      const invBadges = j.invariantsCovered
        .map((inv) => `<span class="inv-pill">${escapeHtml(inv)}</span>`)
        .join("");

      const stepsHtml = j.steps
        .map((s) => {
          const uri = toDataUri(dossierDir, s.imageFile);
          return `
          <div class="step-card">
            <div class="step-head">
              <span class="step-num">${s.index}</span>
              <div>
                <div class="step-title">${escapeHtml(s.title)}</div>
                <div class="step-cap">${escapeHtml(s.caption)}</div>
              </div>
            </div>
            <img src="${uri}" alt="${escapeHtml(s.title)}" class="shot-img" onclick="openZoom(this.src, '${escapeHtml(j.id + " · " + s.title)}')" />
          </div>`;
        })
        .join("\n");

      const deliverablesHtml = j.deliverables
        .map((d) => {
          const pdfImgs = d.pdfPageFiles
            .map((pf, pIdx) => {
              const uri = toDataUri(dossierDir, pf);
              return `
              <div class="pdf-page-wrap">
                <div class="pdf-page-label">PDF Page ${pIdx + 1} (${escapeHtml(d.documentLabel)} ${escapeHtml(d.reference)})</div>
                <img src="${uri}" alt="PDF page ${pIdx + 1}" class="pdf-img" onclick="openZoom(this.src, '${escapeHtml(d.reference + " · PDF Page " + (pIdx + 1))}')" />
              </div>`;
            })
            .join("\n");

          const varsRows = d.mail
            ? Object.entries(d.mail.variables)
                .map(
                  ([k, v]) =>
                    `<tr><td class="vk">${escapeHtml(k)}</td><td class="vv">${escapeHtml(v)}</td></tr>`,
                )
                .join("")
            : "";

          const mailHtml = d.mail
            ? `
            <div class="mail-box">
              <div class="mail-badge">Outbound Transactional Email (EMAIL_CONTRACT)</div>
              <div class="mail-subject">${escapeHtml(d.mail.subjectSummary)}</div>
              <div class="mail-meta">
                <div><strong>To:</strong> <code>${escapeHtml(d.mail.to)}</code></div>
                <div><strong>Resend Template:</strong> <code>${escapeHtml(d.mail.templateAlias)}</code></div>
                <div><strong>Attachments:</strong> ${d.mail.attachments.map((a) => `<span class="att-pill">📎 ${escapeHtml(a)}</span>`).join(" ")}</div>
              </div>
              <table class="vars-table">${varsRows}</table>
            </div>`
            : `<div class="mail-box muted-mail">No outbound email triggered (${escapeHtml(d.label)} — preserves original document without re-mailing).</div>`;

          return `
          <div class="deliv-block">
            <div class="deliv-header">
              <div>
                <span class="deliv-label">${escapeHtml(d.label)}</span>
                <span class="doc-ref">${escapeHtml(d.reference)}</span>
              </div>
              <div class="ledger-pills">
                <span class="lp">doc: <strong>${escapeHtml(d.document)}</strong></span>
                <span class="lp">method: <strong>${escapeHtml(d.paymentMethod ?? "none")}</strong></span>
                <span class="lp">paidVia: <strong>${escapeHtml(d.paidVia ?? "unpaid")}</strong></span>
                <span class="lp ${d.paid ? "lp-paid" : "lp-open"}">${d.paid ? "✓ PAID" : "OPEN"} · ${escapeHtml(d.amountChf)}</span>
              </div>
            </div>
            <div class="deliv-grid">
              <div class="pdf-strip">${pdfImgs}</div>
              ${mailHtml}
            </div>
          </div>`;
        })
        .join("\n");

      return `
      <section id="panel-${j.id}" class="journey-panel ${idx === 0 ? "" : "hidden"}">
        <div class="j-banner">
          <div>
            <h2>${escapeHtml(j.id)} — ${escapeHtml(j.title)}</h2>
            <p class="j-sub">${escapeHtml(j.actorAndChannel)} · ${escapeHtml(j.summary)}</p>
          </div>
          <div class="inv-list">${invBadges}</div>
        </div>

        <h3 class="sec-h">1. Live Browser UI Storyboard (Client SDK + Firestore Rules + Callables)</h3>
        <div class="steps-grid">${stepsHtml}</div>

        <h3 class="sec-h">2. Generated PDF Documents (Storage Emulator) & Outbound Emails</h3>
        <div class="deliv-stack">${deliverablesHtml}</div>
      </section>`;
    })
    .join("\n");

  const html = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Billing & Checkout Verification Dossier — OWW</title>
  <style>
    :root {
      --bg: #0f172a; --surface: #1e293b; --surface2: #0b1120; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8; --green: #22c55e; --amber: #f59e0b;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.45; }
    header { background: var(--surface2); border-bottom: 1px solid var(--border); padding: 16px 24px; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
    header h1 { margin: 0; font-size: 18px; font-weight: 700; }
    .sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .receipt-badges { display: flex; flex-wrap: wrap; gap: 8px; }
    .rbadge { font-size: 12px; font-weight: 600; padding: 5px 10px; border-radius: 999px; border: 1px solid rgba(34,197,94,0.4); background: rgba(34,197,94,0.12); color: #86efac; }
    .tabs { display: flex; gap: 6px; padding: 12px 24px; background: var(--surface); border-bottom: 1px solid var(--border); overflow-x: auto; }
    .tab-btn { background: var(--surface2); color: var(--muted); border: 1px solid var(--border); border-radius: 8px; padding: 8px 13px; font-size: 13px; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 7px; white-space: nowrap; }
    .tab-btn.active { background: #0284c7; color: white; border-color: #38bdf8; }
    .jid { font-family: ui-monospace, monospace; font-size: 11px; opacity: 0.85; padding: 1px 5px; border-radius: 4px; background: rgba(255,255,255,0.12); }
    main { max-width: 1440px; margin: 0 auto; padding: 20px 24px 48px; }
    .hidden { display: none; }
    .j-banner { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px; margin-bottom: 18px; }
    .j-banner h2 { margin: 0; font-size: 17px; }
    .j-sub { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
    .inv-list { display: flex; flex-wrap: wrap; gap: 6px; }
    .inv-pill { font-family: ui-monospace, monospace; font-size: 11px; padding: 3px 8px; border-radius: 6px; background: rgba(56,189,248,0.14); border: 1px solid rgba(56,189,248,0.35); color: var(--accent); }
    .sec-h { font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin: 20px 0 10px; }
    .steps-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; }
    .step-card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
    .step-head { padding: 10px 12px; display: flex; gap: 10px; align-items: flex-start; border-bottom: 1px solid var(--border); }
    .step-num { width: 22px; height: 22px; border-radius: 999px; background: #0284c7; color: white; font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
    .step-title { font-size: 13px; font-weight: 700; }
    .step-cap { font-size: 12px; color: var(--muted); }
    .shot-img { width: 100%; height: auto; display: block; cursor: zoom-in; background: #fff; }
    .deliv-stack { display: flex; flex-direction: column; gap: 16px; }
    .deliv-block { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
    .deliv-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; padding-bottom: 12px; border-bottom: 1px solid var(--border); margin-bottom: 14px; }
    .deliv-label { font-weight: 700; font-size: 14px; margin-right: 8px; }
    .doc-ref { font-family: ui-monospace, monospace; font-size: 13px; padding: 2px 8px; border-radius: 5px; background: var(--surface2); border: 1px solid var(--border); }
    .ledger-pills { display: flex; flex-wrap: wrap; gap: 6px; font-size: 12px; }
    .lp { padding: 3px 8px; border-radius: 6px; background: var(--surface2); border: 1px solid var(--border); color: var(--muted); }
    .lp strong { color: var(--text); }
    .lp-paid { border-color: rgba(34,197,94,0.45); color: #86efac; background: rgba(34,197,94,0.12); font-weight: 700; }
    .lp-open { border-color: rgba(245,158,11,0.45); color: #fcd34d; background: rgba(245,158,11,0.12); font-weight: 700; }
    .deliv-grid { display: grid; grid-template-columns: 1.35fr 1fr; gap: 16px; align-items: start; }
    @media (max-width: 960px) { .deliv-grid { grid-template-columns: 1fr; } }
    .pdf-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .pdf-page-wrap { background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 8px; }
    .pdf-page-label { font-size: 11px; color: var(--muted); margin-bottom: 6px; font-weight: 600; }
    .pdf-img { width: 100%; height: auto; display: block; border-radius: 4px; cursor: zoom-in; background: white; }
    .mail-box { background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; font-size: 12.5px; }
    .muted-mail { color: var(--muted); font-style: italic; }
    .mail-badge { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--accent); font-weight: 700; margin-bottom: 4px; }
    .mail-subject { font-size: 14px; font-weight: 700; margin-bottom: 10px; }
    .mail-meta { display: flex; flex-direction: column; gap: 4px; color: var(--muted); margin-bottom: 10px; }
    .mail-meta code { color: var(--text); background: rgba(255,255,255,0.06); padding: 1px 5px; border-radius: 4px; }
    .att-pill { display: inline-block; background: rgba(56,189,248,0.14); color: var(--accent); padding: 1px 7px; border-radius: 4px; font-family: ui-monospace, monospace; font-size: 11.5px; }
    .vars-table { width: 100%; border-collapse: collapse; font-size: 12px; border-top: 1px solid var(--border); }
    .vars-table td { padding: 5px 6px; border-bottom: 1px solid rgba(51,65,85,0.5); vertical-align: top; }
    .vk { font-family: ui-monospace, monospace; color: var(--muted); width: 42%; }
    .vv { color: var(--text); font-weight: 500; word-break: break-word; }
    #zoom-modal { display: none; position: fixed; inset: 0; background: rgba(2,6,23,0.88); z-index: 50; align-items: center; justify-content: center; flex-direction: column; padding: 20px; cursor: zoom-out; }
    #zoom-modal.open { display: flex; }
    #zoom-modal img { max-width: 95vw; max-height: 86vh; border-radius: 8px; box-shadow: 0 20px 50px rgba(0,0,0,0.6); background: white; }
    #zoom-caption { margin-top: 10px; font-size: 13px; color: var(--text); font-weight: 600; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(domainTitle)} — Full-Seam Verification Dossier</h1>
      <div class="sub">Charter: <code>${escapeHtml(charterPath)}</code> · Commit <code>${escapeHtml(gitSha)}</code> · Click any screen or PDF page to inspect full size</div>
    </div>
    <div class="receipt-badges">
      <span class="rbadge">✓ Stateful Property Suite (${propertyRuns} random sequences${propertyDurationMs != null ? ` · ${(propertyDurationMs / 1000).toFixed(1)}s` : ""})</span>
      <span class="rbadge">✓ ${journeys.length} Frequent Visual Journeys (Real Rules + Functions + Storage PDFs + Mail)</span>
    </div>
  </header>

  <nav class="tabs">${tabsHtml}</nav>
  <main>${renderVerdictBannerHtml(verdict)}${panelsHtml}</main>

  <div id="zoom-modal" onclick="this.classList.remove('open')">
    <img id="zoom-img" src="" alt="Zoomed artifact" />
    <div id="zoom-caption"></div>
  </div>

  <script>
    function selectTab(id) {
      document.querySelectorAll('.journey-panel').forEach(el => el.classList.add('hidden'));
      document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));
      document.getElementById('panel-' + id)?.classList.remove('hidden');
      document.getElementById('tab-' + id)?.classList.add('active');
    }
    function openZoom(src, caption) {
      document.getElementById('zoom-img').src = src;
      document.getElementById('zoom-caption').textContent = caption;
      document.getElementById('zoom-modal').classList.add('open');
    }
  </script>
</body>
</html>`;

  const outPath = join(dossierDir, "billing-dossier.html");
  writeFileSync(outPath, html);
  return outPath;
}
