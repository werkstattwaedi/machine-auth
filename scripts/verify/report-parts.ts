// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Building blocks shared by the PR walkthrough page and the release report. */

import { escapeHtml } from "./report-theme.ts";
import type {
  DossierAuditFinding,
  DossierBillArtifact,
  DossierDomainVerdict,
  DossierMailPreview,
  DossierVerdictLevel,
} from "./types.ts";

export type Tone = "ok" | "remark" | "bad" | "open";

export const VERDICT_TONE: Record<DossierVerdictLevel, Tone> = {
  "OK to deploy": "ok",
  "OK with remarks": "remark",
  "NOT OK": "bad",
};

/** One recorded picture. `rel` is its path in the recording, `src` what the page loads. */
export interface Shot {
  rel: string;
  src: string;
  caption: string;
  /** A phone screen: shown small. */
  narrow: boolean;
  /** Other names a finding may use for it. */
  aliases?: string[];
}

export function renderPill(label: string, tone: Tone): string {
  return `<span class="pill ${tone}">${escapeHtml(label)}</span>`;
}

export function renderVerdict(label: string, tone: Tone): string {
  return `<p class="verdict ${tone}">${escapeHtml(label)}</p>`;
}

export function renderCounts(parts: string[]): string {
  return `<div class="counts">${parts.map((p) => `<span>${escapeHtml(p)}</span>`).join("")}</div>`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function renderShot(shot: Shot): string {
  const alt = escapeHtml(shot.caption);
  return `<button type="button" class="shot${shot.narrow ? " narrow" : ""}" data-zoom="${alt}"><img src="${escapeHtml(shot.src)}" alt="${alt}"></button>`;
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.png$/i, "");

const names = (s: Shot) => [s.rel, ...(s.aliases ?? [])];

/**
 * The picture a finding is about. Reviewers write `step` freely: a path from
 * the recording, one with folders in front, or just a file name in a sentence.
 */
export function locateShot(step: string | undefined, shots: Shot[]): Shot | undefined {
  if (!step) return undefined;
  const words = step
    .replace(/\\/g, "/")
    .split(/[\s,;()`]+/)
    .map((w) => w.replace(/^["'«“”‘’]+|["'»“”‘’.:!?]+$/g, ""))
    .filter(Boolean);
  return (
    shots.find((s) => names(s).some((n) => words.some((w) => w === n || w.endsWith(`/${n}`)))) ??
    shots.find((s) => names(s).some((n) => words.some((w) => fileName(w) === fileName(n))))
  );
}

export function isBlocking(f: DossierAuditFinding): boolean {
  return f.isNew !== false && (f.severity === "blocker" || f.severity === "major");
}

/** The answer of one or more reviews together: never better than any finding or result in them. */
export function overallVerdict(verdicts: DossierDomainVerdict[]): DossierVerdictLevel {
  const findings = verdicts.flatMap((v) => v.findings);
  const results = verdicts.flatMap((v) => v.journeyResults ?? []);
  if (
    verdicts.some((v) => v.verdict === "NOT OK") ||
    findings.some(isBlocking) ||
    results.some((r) => r.result === "FAIL")
  ) {
    return "NOT OK";
  }
  const remarks =
    findings.length > 0 ||
    verdicts.some((v) => v.verdict === "OK with remarks") ||
    results.some((r) => r.result === "REMARK");
  return remarks ? "OK with remarks" : "OK to deploy";
}

export interface AttentionSource {
  /** Where it comes from, when the page covers more than one recording. */
  label?: string;
  verdict: DossierDomainVerdict;
  shots: Shot[];
}

const SEVERITY_ORDER = ["blocker", "major", "minor", "cosmetic"];

/** Section 1: what keeps the report incomplete, then findings (worst first), then questions. */
export function renderAttention(sources: AttentionSource[], gaps: string[] = []): string {
  const rank = (f: DossierAuditFinding) =>
    (isBlocking(f) ? 0 : 10) + SEVERITY_ORDER.indexOf(f.severity);
  const findings = sources
    .flatMap((source) => source.verdict.findings.map((f) => ({ f, source })))
    .sort((a, b) => rank(a.f) - rank(b.f));

  const findingItems = findings.map(({ f, source }) => {
    const shot = locateShot(f.step, source.shots);
    const about = [f.journeyId, shot?.caption ?? f.step].filter(Boolean).join(" · ");
    const where = about || source.label || "";
    return `<div class="item"><div>${renderPill(
      isBlocking(f) ? `Blocks: ${f.severity}` : f.severity,
      isBlocking(f) ? "bad" : "remark",
    )}<p>${escapeHtml(f.summary)}</p><p class="mute">${escapeHtml(where)}${where ? " · " : ""}${
      f.isNew === false ? "was there before" : "new"
    }</p></div>${shot ? renderShot(shot) : ""}</div>`;
  });
  const questions = sources.flatMap((source) =>
    (source.verdict.noticedAlongTheWay ?? []).map(
      (text) =>
        `<div class="item"><div>${renderPill("Is this intended?", "open")}<p>${escapeHtml(text)}</p>${
          source.label ? `<p class="mute">${escapeHtml(source.label)}</p>` : ""
        }</div></div>`,
    ),
  );

  const body = [
    gaps.length > 0
      ? `<ul class="plain">${gaps.map((g) => `<li>${escapeHtml(g)}</li>`).join("")}</ul>`
      : "",
    ...findingItems,
    ...questions,
  ].join("");
  return `<section><h2>Needs your attention</h2>${body || "<p>Nothing.</p>"}</section>`;
}

export function renderNotCovered(items: string[], reviewed: boolean): string {
  return `<section><h2>Not covered</h2>${
    items.length > 0
      ? `<ul class="plain">${items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`
      : `<p>${reviewed ? "The reviewer noted no gaps." : "Unknown until it is reviewed."}</p>`
  }</section>`;
}

/** The email as text. Also the source of the card picture that goes into PRs. */
export function renderMailCard(mail: DossierMailPreview, attributes = ""): string {
  const row = (name: string, value: string) =>
    // Variable names may wrap after an underscore, not in the middle of a word.
    `<tr><td>${escapeHtml(name).replaceAll("_", "_<wbr>")}</td><td>${escapeHtml(value)}</td></tr>`;
  return `<div class="mail"${attributes}><div class="kind">Email</div><h5>${escapeHtml(mail.subjectSummary)}</h5><table>${[
    row("To", mail.to),
    row("Attachments", mail.attachments.join(", ") || "none"),
    row("Template", mail.templateAlias),
    ...Object.entries(mail.variables).map(([k, v]) => row(k, v)),
  ].join("")}</table></div>`;
}

export function deliverableShots(
  d: DossierBillArtifact,
  toShot: (rel: string, caption: string) => Shot | undefined,
): Shot[] {
  return d.pdfPageFiles.flatMap((rel, i) => {
    const shot = toShot(rel, `${d.documentLabel} ${d.reference}, PDF page ${i + 1}`);
    return shot ? [shot] : [];
  });
}

/** Everything a finding about this bill can point at: the PDF pages and the email's picture. */
export function locatableShots(
  d: DossierBillArtifact,
  toShot: (rel: string, caption: string) => Shot | undefined,
): Shot[] {
  const mail = d.mail?.imageFile
    ? toShot(d.mail.imageFile, `${d.documentLabel} ${d.reference}, email`)
    : undefined;
  return [...deliverableShots(d, toShot), ...(mail ? [mail] : [])];
}

/** A bill: its state, every PDF page, then the email it sent. */
export function renderDeliverable(d: DossierBillArtifact, pages: Shot[]): string {
  const how = [d.paymentMethod, d.paidVia && d.paidVia !== d.paymentMethod ? `paid via ${d.paidVia}` : ""]
    .filter(Boolean)
    .join(", ");
  return `<div class="doc"><div><h4>${escapeHtml(d.label)}</h4><code>${escapeHtml(d.reference)}</code>${renderPill(
    `${d.paid ? "Paid" : "Open"} · ${d.amountChf}`,
    d.paid ? "ok" : "remark",
  )}${how ? `<span class="mute">${escapeHtml(how)}</span>` : ""}</div><div class="docbody"><div class="pages">${pages
    .map((p) => renderShot({ ...p, narrow: false }))
    .join("")}</div>${
    d.mail ? renderMailCard(d.mail) : '<p class="mute">No email is sent for this one.</p>'
  }</div></div>`;
}
