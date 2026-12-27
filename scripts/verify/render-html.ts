// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * 100% offline-safe HTML compiler for both per-PR walkthrough pages
 * (`verify page`) and pre-deploy domain/release verification dossiers
 * (`npm run dossier:compile`).
 *
 * Zero external stylesheets, fonts, or CDNs. Supports stills-only and `.webm`
 * filmed runs, single-version and side-by-side Before/After comparisons,
 * multi-page Storage PDF renders, `EMAIL_CONTRACT` outbound email preview
 * cards, reviewer verdicts, and release PR walkthrough deltas.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type {
  DossierBillArtifact,
  DossierDomainVerdict,
  DossierJourneyRecord,
  RecordedRunManifest,
  RecordedStep,
  ReleaseWalkthroughSummary,
  ViewportMeta,
} from "./types.ts";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizePrsField(rawPrs: unknown): number[] | undefined {
  if (!Array.isArray(rawPrs)) return undefined;
  const nums = [
    ...new Set(
      rawPrs
        .map((v) => Number(v))
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    ),
  ];
  return nums.length > 0 ? nums : undefined;
}

/** Normalize either a `RecordedRunManifest` or a legacy `RecordedStep[]` array. */
export function normalizeRunManifest(raw: unknown): RecordedRunManifest {
  if (Array.isArray(raw)) {
    const steps: RecordedStep[] = raw.map((item, idx) => {
      const prs = normalizePrsField(item?.prs);
      return {
        index: typeof item?.index === "number" ? item.index : idx + 1,
        caption: String(item?.caption ?? `Step ${idx + 1}`),
        ...(item?.clip ? { clip: String(item.clip) } : {}),
        ...(item?.webpClip ? { webpClip: String(item.webpClip) } : {}),
        ...(prs ? { prs } : {}),
        stills: Array.isArray(item?.stills) ? item.stills.map(String) : [],
        ...(Array.isArray(item?.deliverables) ? { deliverables: item.deliverables } : {}),
      };
    });
    const filmed = steps.some((s) => Boolean(s.clip || s.webpClip));
    const defaultViewport: ViewportMeta = { width: 1280, height: 800, mobile: false };
    return { viewport: defaultViewport, filmed, steps };
  }
  const obj = (raw ?? {}) as Partial<RecordedRunManifest>;
  const steps: RecordedStep[] = Array.isArray(obj.steps)
    ? obj.steps.map((item, idx) => {
        const prs = normalizePrsField(item?.prs);
        return {
          index: typeof item?.index === "number" ? item.index : idx + 1,
          caption: String(item?.caption ?? `Step ${idx + 1}`),
          ...(item?.clip ? { clip: String(item.clip) } : {}),
          ...(item?.webpClip ? { webpClip: String(item.webpClip) } : {}),
          ...(prs ? { prs } : {}),
          stills: Array.isArray(item?.stills) ? item.stills.map(String) : [],
          ...(Array.isArray(item?.deliverables) ? { deliverables: item.deliverables } : {}),
        };
      })
    : [];
  const viewport: ViewportMeta = {
    width: Number(obj.viewport?.width ?? 1280),
    height: Number(obj.viewport?.height ?? 800),
    mobile: Boolean(obj.viewport?.mobile ?? (Number(obj.viewport?.width ?? 1280) < 600)),
  };
  const filmed =
    typeof obj.filmed === "boolean"
      ? obj.filmed
      : steps.some((s) => Boolean(s.clip || s.webpClip));
  return {
    viewport,
    filmed,
    ...(obj.webpVideo ? { webpVideo: String(obj.webpVideo) } : {}),
    steps,
  };
}

/** Pair steps between `before` and `after` by caption while preserving relative order. */
export function pairSteps(
  before: RecordedStep[],
  after: RecordedStep[],
): Array<{ caption: string; before?: RecordedStep; after?: RecordedStep }> {
  const rows: Array<{ caption: string; before?: RecordedStep; after?: RecordedStep }> = [];
  const rest = [...before];
  for (const step of after) {
    const at = rest.findIndex((s) => s.caption === step.caption);
    if (at >= 0) {
      for (const only of rest.splice(0, at)) {
        rows.push({ caption: only.caption, before: only });
      }
      rows.push({ caption: step.caption, before: rest.shift(), after: step });
    } else {
      rows.push({ caption: step.caption, after: step });
    }
  }
  for (const only of rest) {
    rows.push({ caption: only.caption, before: only });
  }
  return rows;
}

export function renderMailPreviewCardHtml(
  d: DossierBillArtifact,
  resolveSrc: (rel: string) => string,
): string {
  if (!d.mail) {
    return `<div class="mail-box muted-mail">No outbound email triggered (${escapeHtml(d.label)} — preserves original document without re-mailing).</div>`;
  }
  const varsRows = Object.entries(d.mail.variables)
    .map(
      ([k, v]) =>
        `<tr><td class="vk">${escapeHtml(k)}</td><td class="vv">${escapeHtml(v)}</td></tr>`,
    )
    .join("");
  const cardImgHtml = d.mail.imageFile
    ? (() => {
        const src = resolveSrc(d.mail.imageFile);
        return src
          ? `<div class="mail-png-wrap"><img src="${escapeHtml(src)}" alt="${escapeHtml(d.mail.subjectSummary)}" class="pdf-img" data-zoom-src="${escapeHtml(src)}" data-zoom-caption="${escapeHtml(`${d.reference} · EMAIL_CONTRACT`)}" /></div>`
          : "";
      })()
    : "";

  return `
  <div class="mail-box">
    <div class="mail-badge">Outbound Transactional Email (EMAIL_CONTRACT)</div>
    <div class="mail-subject">${escapeHtml(d.mail.subjectSummary)}</div>
    <div class="mail-meta">
      <div><strong>To:</strong> <code>${escapeHtml(d.mail.to)}</code></div>
      <div><strong>Resend Template:</strong> <code>${escapeHtml(d.mail.templateAlias)}</code></div>
      <div><strong>Attachments:</strong> ${d.mail.attachments.map((a) => `<span class="att-pill">${escapeHtml(a)}</span>`).join(" ")}</div>
    </div>
    <table class="vars-table">${varsRows}</table>
    ${cardImgHtml}
  </div>`;
}

export function renderDeliverableBlockHtml(
  d: DossierBillArtifact,
  resolveSrc: (rel: string) => string,
): string {
  const pdfImgs = d.pdfPageFiles
    .map((pf, pIdx) => {
      const src = resolveSrc(pf);
      return `
      <div class="pdf-page-wrap">
        <div class="pdf-page-label">PDF Page ${pIdx + 1} (${escapeHtml(d.documentLabel)} ${escapeHtml(d.reference)})</div>
        <img src="${escapeHtml(src)}" alt="PDF page ${pIdx + 1}" class="pdf-img" data-zoom-src="${escapeHtml(src)}" data-zoom-caption="${escapeHtml(`${d.reference} · PDF Page ${pIdx + 1}`)}" />
      </div>`;
    })
    .join("\n");

  const mailHtml = renderMailPreviewCardHtml(d, resolveSrc);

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
        <span class="lp ${d.paid ? "lp-paid" : "lp-open"}">${d.paid ? "PAID" : "OPEN"} · ${escapeHtml(d.amountChf)}</span>
      </div>
    </div>
    <div class="deliv-grid">
      <div class="pdf-strip">${pdfImgs}</div>
      ${mailHtml}
    </div>
  </div>`;
}

export function renderVerdictBannerHtml(
  verdict: DossierDomainVerdict | null,
  opts?: { heading?: string },
): string {
  if (!verdict) return "";
  const heading = opts?.heading ?? "Pre-Deploy Multimodal Audit Verdict";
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
              `<li><code>[${escapeHtml(f.severity)}${f.isNew === false ? " · pre-existing" : ""}]</code>${f.journeyId ? ` <strong>${escapeHtml(f.journeyId)}</strong>:` : ""}${f.step ? ` (${escapeHtml(f.step)})` : ""} ${escapeHtml(f.summary)}</li>`,
          )
          .join("")}</ul></div>`
      : "";

  const noticedHtml =
    verdict.noticedAlongTheWay && verdict.noticedAlongTheWay.length > 0
      ? `<div style="margin-top:8px;font-size:12.5px;"><strong>Noticed along the way (is this intended?):</strong><ul style="margin:4px 0 0 18px;padding:0;">${verdict.noticedAlongTheWay
          .map((n) => `<li>${escapeHtml(n)}</li>`)
          .join("")}</ul></div>`
      : "";

  const notCoveredHtml =
    verdict.notCovered && verdict.notCovered.length > 0
      ? `<div style="margin-top:8px;font-size:12.5px;"><strong>Not covered:</strong><ul style="margin:4px 0 0 18px;padding:0;">${verdict.notCovered
          .map((nc) => `<li>${escapeHtml(nc)}</li>`)
          .join("")}</ul></div>`
      : "";

  return `
  <div style="border:1px solid;border-radius:10px;padding:12px 16px;margin-bottom:16px;${tone}">
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center;">
      <div style="font-weight:700;font-size:14px;">${escapeHtml(heading)}: ${escapeHtml(verdict.verdict)}</div>
      <div style="font-size:12px;color:var(--muted);">Commit <code>${escapeHtml(verdict.commit)}</code> · Audited ${escapeHtml(verdict.auditedAt)}</div>
    </div>
    ${findingsHtml}
    ${noticedHtml}
    ${notCoveredHtml}
  </div>`;
}

function renderWalkthroughVerdictSection(verdict: DossierDomainVerdict | null): string {
  if (!verdict) return "";
  return `<section class="soft"><div class="in">${renderVerdictBannerHtml(verdict, {
    heading: "Visual Review Verdict",
  })}</div></section>`;
}

const WALKTHROUGH_CSS = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#10201f);--ink:light-dark(#14201f,#e9f3f2);--mute:light-dark(#4c5f5d,#a5bab7);--muted:var(--mute);--teal:light-dark(#0c5c63,#0b4d53);--soft:light-dark(#e3f4f4,#17302f);--surface:light-dark(#f4f8f8,#152a29);--surface2:light-dark(#ffffff,#0e1d1c);--line:light-dark(#cfdedd,#2c4644);--border:var(--line);--text:var(--ink);--accent:light-dark(#0c5c63,#5eead4);--red:light-dark(#b3261e,#ff9d94);--yel:#f7d154}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow-x:clip}
h1,h2,h3{font-family:Georgia, Cambria, "Times New Roman", serif;line-height:1.15;margin:0;text-wrap:balance}
h1{font-size:clamp(28px,5vw,44px)}h2{font-size:26px;margin-bottom:8px}h3{font-size:18px;margin-bottom:14px}
p{margin:0 0 12px;max-width:72ch}
.in{max-width:1160px;margin:auto;padding:32px 18px}
header{background:var(--teal);color:#fff}header p{margin-top:10px;font-size:17px;opacity:0.95}
.grid{display:grid;gap:16px;grid-template-columns:repeat(2,minmax(0,1fr));max-width:780px}
.grid.one{grid-template-columns:minmax(0,1fr);max-width:390px}
.wide .grid{max-width:none}.wide .grid.one{max-width:920px}
video,img{width:100%;height:auto;display:block;border-radius:8px}video{background:#1f2937}
a img,.shot-link img{border:1px solid var(--line);margin-top:10px;cursor:zoom-in}
figure{margin:0}figcaption{font-weight:600;margin-bottom:8px}
button{font:600 15px system-ui,-apple-system,sans-serif;min-height:42px;padding:0 18px;border:0;border-radius:6px;background:var(--yel);color:#14201f;margin-top:16px;cursor:pointer}
.soft{background:var(--soft)}
.step{padding:24px 0;border-top:1px solid var(--line)}
.none{color:var(--mute);border:1px dashed var(--line);border-radius:8px;padding:16px}
.finds{list-style:none;padding:0;margin:16px 0 0}
.finds li{padding:14px 0;border-top:1px solid var(--line);display:grid;grid-template-columns:120px minmax(0,1fr);gap:12px}
.lv{font-weight:600}.lv.block{color:var(--red)}small{display:block;color:var(--mute);font-size:14px}
.deliv-stack{display:flex;flex-direction:column;gap:14px;margin-top:14px}
.deliv-block{background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:14px 16px}
.deliv-header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;padding-bottom:10px;border-bottom:1px solid var(--border);margin-bottom:12px}
.deliv-label{font-weight:700;font-size:14px;margin-right:8px}
.doc-ref{font-family:ui-monospace,monospace;font-size:13px;padding:2px 8px;border-radius:5px;background:var(--surface2);border:1px solid var(--border)}
.ledger-pills{display:flex;flex-wrap:wrap;gap:6px;font-size:12px}
.lp{padding:3px 8px;border-radius:6px;background:var(--surface2);border:1px solid var(--border);color:var(--mute)}
.lp strong{color:var(--text)}
.lp-paid{border-color:rgba(34,197,94,0.45);color:#15803d;background:rgba(34,197,94,0.14);font-weight:700}
.lp-open{border-color:rgba(245,158,11,0.45);color:#b45309;background:rgba(245,158,11,0.14);font-weight:700}
.deliv-grid{display:grid;grid-template-columns:1.3fr 1fr;gap:14px;align-items:start}
@media(max-width:860px){.deliv-grid{grid-template-columns:1fr}.finds li{grid-template-columns:1fr;gap:2px}.wide .grid{grid-template-columns:1fr}}
.pdf-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.pdf-page-wrap{background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:8px}
.pdf-page-label{font-size:11px;color:var(--mute);margin-bottom:6px;font-weight:600}
.pdf-img{width:100%;height:auto;display:block;border-radius:4px;cursor:zoom-in;background:#fff}
.mail-box{background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:12px 14px;font-size:12.5px}
.muted-mail{color:var(--mute);font-style:italic}
.mail-badge{font-size:11px;text-transform:uppercase;letter-spacing:0.04em;color:var(--accent);font-weight:700;margin-bottom:4px}
.mail-subject{font-size:14px;font-weight:700;margin-bottom:10px}
.mail-meta{display:flex;flex-direction:column;gap:4px;color:var(--mute);margin-bottom:10px}
.mail-meta code{color:var(--text);background:rgba(127,127,127,0.12);padding:1px 5px;border-radius:4px}
.att-pill{display:inline-block;background:rgba(12,92,99,0.14);color:var(--accent);padding:1px 7px;border-radius:4px;font-family:ui-monospace,monospace;font-size:11.5px}
.vars-table{width:100%;border-collapse:collapse;font-size:12px;border-top:1px solid var(--border)}
.vars-table td{padding:5px 6px;border-bottom:1px solid var(--border);vertical-align:top}
.vk{font-family:ui-monospace,monospace;color:var(--mute);width:42%}
.vv{color:var(--text);font-weight:500;word-break:break-word}
.mail-png-wrap{margin-top:10px}
#zoom-modal{display:none;position:fixed;inset:0;background:rgba(2,6,23,0.88);z-index:50;align-items:center;justify-content:center;flex-direction:column;padding:20px;cursor:zoom-out}
#zoom-modal.open{display:flex}
#zoom-modal img{max-width:95vw;max-height:86vh;border-radius:8px;background:#fff}
#zoom-caption{margin-top:10px;font-size:13px;color:#f1f5f9;font-weight:600}
`;

export function buildWalkthroughHtml(opts: {
  title: string;
  intro?: string;
  after: RecordedRunManifest;
  before?: RecordedRunManifest | null;
  verdict?: DossierDomainVerdict | null;
}): string {
  const { title, intro = "", after, before = null, verdict = null } = opts;
  const wide = after.viewport.width > 600;
  const filmed = after.filmed;
  const versions = (before ? ["before", "after"] : ["after"]) as Array<"before" | "after">;
  const names = { before: "Before", after: "After" } as const;
  const gridClass = before ? "grid" : "grid one";
  const label = (v: "before" | "after") => (before ? `<figcaption>${names[v]}</figcaption>` : "");
  const renderVideo = (src: string, aria: string) =>
    `<video src="${escapeHtml(src)}" controls muted playsinline preload="metadata" aria-label="${escapeHtml(aria)}"></video>`;
  const renderStill = (src: string, alt: string) =>
    `<a class="shot-link" href="${escapeHtml(src)}" data-zoom-src="${escapeHtml(src)}" data-zoom-caption="${escapeHtml(alt)}"><img loading="lazy" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"></a>`;

  const stepsHtml = pairSteps(before?.steps ?? [], after.steps)
    .map((row) => {
      const cells = versions.map((v) => {
        const s = row[v];
        if (!s) {
          return `<figure>${label(v)}<div class="none">Not present in this version</div></figure>`;
        }
        const clipHtml =
          filmed && s.clip ? renderVideo(`${v}/${s.clip}`, `${names[v]}: ${row.caption}`) : "";
        const stillsHtml = s.stills
          .map((f) => renderStill(`${v}/${f}`, `${names[v]}: ${row.caption}`))
          .join("");
        const delivsHtml =
          s.deliverables && s.deliverables.length > 0
            ? `<div class="deliv-stack">${s.deliverables
                .map((d) => renderDeliverableBlockHtml(d, (rel) => `${v}/${rel}`))
                .join("")}</div>`
            : "";
        return `<figure>${label(v)}${clipHtml}${stillsHtml}${delivsHtml}</figure>`;
      });
      const stepPrs = [
        ...new Set([...(row.after?.prs ?? []), ...(row.before?.prs ?? [])]),
      ];
      const prsHtml =
        stepPrs.length > 0
          ? ` <span style="font-family:ui-monospace,monospace;font-size:13px;font-weight:600;opacity:0.8;">(${stepPrs
              .map((n) => `#${n}`)
              .join(", ")})</span>`
          : "";
      return `<div class="step"><h3>${escapeHtml(row.caption)}${prsHtml}</h3><div class="${gridClass}">${cells.join("")}</div></div>`;
    })
    .join("\n");

  const verdictHtml = renderWalkthroughVerdictSection(verdict);
  const headerVideos = filmed
    ? `<div class="${gridClass}" style="margin-top:22px">${versions
        .map((v) => `<figure>${label(v)}${renderVideo(`${v}/video.webm`, names[v])}</figure>`)
        .join("")}</div>${before ? '<button id="both" type="button">Play both from the start</button>' : ""}`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(`Walkthrough: ${title}`)}</title>
  <style>${WALKTHROUGH_CSS}</style>
</head>
<body${wide ? ' class="wide"' : ""}>
  <header>
    <div class="in">
      <h1>${escapeHtml(title)}</h1>
      ${intro ? `<p>${escapeHtml(intro)}</p>` : ""}
      ${headerVideos}
    </div>
  </header>
  ${filmed ? verdictHtml : ""}
  <section>
    <div class="in">
      <h2>${filmed ? "Step by step" : "The screens"}</h2>
      ${stepsHtml}
    </div>
  </section>
  ${filmed ? "" : verdictHtml}
  <div id="zoom-modal">
    <img id="zoom-img" src="" alt="">
    <div id="zoom-caption"></div>
  </div>
  <script>
    function openZoom(src, caption) {
      document.getElementById('zoom-img').src = src;
      document.getElementById('zoom-caption').textContent = caption;
      document.getElementById('zoom-modal').classList.add('open');
    }
    document.getElementById('zoom-modal')?.addEventListener('click', function () {
      this.classList.remove('open');
    });
    document.addEventListener('click', function (event) {
      const target = event.target instanceof Element ? event.target : null;
      const zoomEl = target ? target.closest('[data-zoom-src]') : null;
      if (zoomEl) {
        event.preventDefault();
        openZoom(
          zoomEl.getAttribute('data-zoom-src') || '',
          zoomEl.getAttribute('data-zoom-caption') || '',
        );
      }
    });
    document.getElementById('both')?.addEventListener('click', function () {
      for (const v of document.querySelectorAll('header video')) {
        v.currentTime = 0;
        v.play().catch(function () {});
      }
    });
  </script>
</body>
</html>
`;
}

function copyRunMedia(srcVersionDir: string, dstVersionDir: string, manifest: RecordedRunManifest): void {
  mkdirSync(dstVersionDir, { recursive: true });
  for (const dirName of ["stills", "clips", "assets"]) {
    const sub = join(srcVersionDir, dirName);
    if (existsSync(sub)) {
      cpSync(sub, join(dstVersionDir, dirName), { recursive: true });
    }
  }
  if (manifest.filmed && existsSync(join(srcVersionDir, "video.webm"))) {
    cpSync(join(srcVersionDir, "video.webm"), join(dstVersionDir, "video.webm"));
  }
  if (manifest.filmed && existsSync(join(srcVersionDir, "video.webp"))) {
    cpSync(join(srcVersionDir, "video.webp"), join(dstVersionDir, "video.webp"));
  }
  // Copy any explicitly referenced relative files outside standard subdirs.
  const refs = new Set<string>();
  if (manifest.webpVideo) refs.add(manifest.webpVideo);
  for (const step of manifest.steps) {
    if (step.clip) refs.add(step.clip);
    if (step.webpClip) refs.add(step.webpClip);
    for (const st of step.stills) refs.add(st);
    for (const d of step.deliverables ?? []) {
      for (const pf of d.pdfPageFiles) refs.add(pf);
      if (d.mail?.imageFile) refs.add(d.mail.imageFile);
    }
  }
  const srcRoot = resolve(srcVersionDir);
  const dstRoot = resolve(dstVersionDir);
  for (const rel of refs) {
    const srcFile = resolve(srcRoot, rel);
    if (!srcFile.startsWith(srcRoot + sep)) {
      throw new Error(`Refusing path traversal outside run media directory: "${rel}"`);
    }
    const cleanRel = relative(srcRoot, srcFile);
    const dstFile = resolve(dstRoot, cleanRel);
    if (!dstFile.startsWith(dstRoot + sep)) {
      throw new Error(`Refusing destination path traversal: "${rel}"`);
    }
    if (existsSync(srcFile) && !existsSync(dstFile)) {
      mkdirSync(dirname(dstFile), { recursive: true });
      cpSync(srcFile, dstFile);
    }
  }
}

export function renderWalkthroughPage(opts: {
  dir: string;
  title: string;
  intro?: string;
}): string {
  const { dir, title, intro } = opts;
  const hasAfterSubdir = existsSync(join(dir, "after", "steps.json"));
  const hasRootSteps = !hasAfterSubdir && existsSync(join(dir, "steps.json"));
  if (!hasAfterSubdir && !hasRootSteps) {
    throw new Error(`No after/steps.json (or steps.json) found in ${dir}`);
  }

  const afterSrcDir = hasAfterSubdir ? join(dir, "after") : dir;
  const afterManifest = normalizeRunManifest(
    JSON.parse(readFileSync(join(afterSrcDir, "steps.json"), "utf-8")),
  );

  const beforeSrcDir = join(dir, "before");
  const beforeManifest =
    hasAfterSubdir && existsSync(join(beforeSrcDir, "steps.json"))
      ? normalizeRunManifest(JSON.parse(readFileSync(join(beforeSrcDir, "steps.json"), "utf-8")))
      : null;

  const verdictPath = join(dir, "verdict.json");
  const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
    ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
    : null;

  const pageDir = join(dir, "page");
  rmSync(pageDir, { recursive: true, force: true });
  mkdirSync(pageDir, { recursive: true });

  copyRunMedia(afterSrcDir, join(pageDir, "after"), afterManifest);
  if (beforeManifest) {
    copyRunMedia(beforeSrcDir, join(pageDir, "before"), beforeManifest);
  }

  const html = buildWalkthroughHtml({
    title,
    intro,
    after: afterManifest,
    before: beforeManifest,
    verdict,
  });
  const outHtml = join(pageDir, "index.html");
  writeFileSync(outHtml, html);
  return outHtml;
}

function toDataUri(dir: string, relFile: string, mime = "image/png"): string {
  const full = join(dir, relFile);
  if (!existsSync(full)) return "";
  const b64 = readFileSync(full).toString("base64");
  return `data:${mime};base64,${b64}`;
}

export interface StepZeroRecording {
  changesDir: string;
  mediaDir: string;
  manifest: RecordedRunManifest;
  verdict: DossierDomainVerdict | null;
  prs: number[];
  pngFiles: string[];
}

export function loadStepZeroRecording(dossierRootDir: string): StepZeroRecording | null {
  const changesDir = join(dossierRootDir, "changes");
  if (!existsSync(changesDir)) return null;

  const afterStepsPath = join(changesDir, "after", "steps.json");
  const rootStepsPath = join(changesDir, "steps.json");
  let mediaDir: string;
  let stepsPath: string;
  if (existsSync(afterStepsPath)) {
    mediaDir = join(changesDir, "after");
    stepsPath = afterStepsPath;
  } else if (existsSync(rootStepsPath)) {
    mediaDir = changesDir;
    stepsPath = rootStepsPath;
  } else {
    return null;
  }

  const manifest = normalizeRunManifest(JSON.parse(readFileSync(stepsPath, "utf-8")));
  const verdictPath = existsSync(join(changesDir, "verdict.json"))
    ? join(changesDir, "verdict.json")
    : join(mediaDir, "verdict.json");
  const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
    ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
    : null;

  const prSet = new Set<number>();
  const pngSet = new Set<string>();
  const relPrefix = mediaDir === changesDir ? "changes" : "changes/after";
  for (const step of manifest.steps) {
    for (const pr of step.prs ?? []) prSet.add(pr);
    for (const st of step.stills) pngSet.add(`${relPrefix}/${st}`);
    for (const d of step.deliverables ?? []) {
      for (const pf of d.pdfPageFiles) pngSet.add(`${relPrefix}/${pf}`);
      if (d.mail?.imageFile) pngSet.add(`${relPrefix}/${d.mail.imageFile}`);
    }
  }

  return {
    changesDir,
    mediaDir,
    manifest,
    verdict,
    prs: [...prSet].sort((a, b) => a - b),
    pngFiles: [...pngSet],
  };
}

export function renderStepZeroHtml(
  stepZero?: StepZeroRecording | null,
  releaseSummary?: ReleaseWalkthroughSummary | null,
): string {
  if (!stepZero || stepZero.manifest.steps.length === 0) return "";
  const urlByPr = new Map<number, string>();
  for (const e of releaseSummary?.entries ?? []) {
    if (e.url) urlByPr.set(e.number, e.url);
  }
  const renderPrPill = (pr: number) => {
    const href =
      urlByPr.get(pr) ?? `https://github.com/werkstattwaedi/machine-auth/pull/${pr}`;
    return `<a href="${escapeHtml(href)}" class="inv-pill" style="text-decoration:none;">#${pr}</a>`;
  };

  const videoUri =
    stepZero.manifest.filmed && existsSync(join(stepZero.mediaDir, "video.webm"))
      ? toDataUri(stepZero.mediaDir, "video.webm", "video/webm")
      : "";
  const videoBlock = videoUri
    ? `<div style="margin:12px 0 16px;"><video src="${videoUri}" controls muted playsinline style="max-width:860px;width:100%;border-radius:10px;border:1px solid var(--border);"></video></div>`
    : "";

  const stepsHtml = stepZero.manifest.steps
    .map((s) => {
      const prBadges =
        s.prs && s.prs.length > 0
          ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">${s.prs
              .map(renderPrPill)
              .join("")}</div>`
          : "";
      const stillsHtml = s.stills
        .map((st) => {
          const uri = toDataUri(stepZero.mediaDir, st);
          if (!uri) return "";
          return `<img src="${uri}" alt="${escapeHtml(s.caption)}" class="shot-img" data-zoom-src="${escapeHtml(uri)}" data-zoom-caption="${escapeHtml(`Step 0 · ${s.caption}`)}" />`;
        })
        .join("\n");
      const delivsHtml =
        s.deliverables && s.deliverables.length > 0
          ? `<div class="deliv-stack" style="padding:10px 12px;">${s.deliverables
              .map((d) =>
                renderDeliverableBlockHtml(d, (rel) => toDataUri(stepZero.mediaDir, rel)),
              )
              .join("\n")}</div>`
          : "";
      return `
      <div class="step-card">
        <div class="step-head">
          <span class="step-num">${s.index}</span>
          <div>
            <div class="step-title">${escapeHtml(s.caption)}</div>
            ${prBadges}
          </div>
        </div>
        ${stillsHtml}
        ${delivsHtml}
      </div>`;
    })
    .join("\n");

  const coveredPrSummary =
    stepZero.prs.length > 0
      ? ` · PRs shown: ${stepZero.prs.map((n) => `#${n}`).join(", ")}`
      : "";

  return `
  <section class="rel-section step0-section">
    <div class="rel-head">
      <div>
        <h2 style="margin:0;font-size:17px;">Step 0 — What Changed on the Screens in This Release</h2>
        <div style="font-size:12px;color:var(--muted);margin-top:2px;">Combined walkthrough recorded at <code>HEAD</code> (${stepZero.manifest.steps.length} step${stepZero.manifest.steps.length === 1 ? "" : "s"}${escapeHtml(coveredPrSummary)})</div>
      </div>
    </div>
    ${renderVerdictBannerHtml(stepZero.verdict, { heading: "Step 0 · Combined Release Walkthrough Verdict" })}
    ${videoBlock}
    <div class="steps-grid">${stepsHtml}</div>
  </section>`;
}

export function renderReleaseDeltaHtml(summary?: ReleaseWalkthroughSummary | null): string {
  if (!summary) return "";
  const itemsHtml =
    summary.entries.length === 0
      ? `<p style="margin:6px 0 0;font-size:13px;color:var(--muted);">No UI, PDF, or mail pull requests merged since <code>${escapeHtml(summary.sinceRef)}</code>.</p>`
      : `<div class="rel-list">${summary.entries
          .map((e) => {
            const prLink = e.url
              ? `<a href="${escapeHtml(e.url)}" class="rel-pr-link">#${e.number} ${escapeHtml(e.title)}</a>`
              : `<span class="rel-pr-link">#${e.number} ${escapeHtml(e.title)}</span>`;

            const walkBadge = e.needsReleaseWalk
              ? `<span class="rel-badge rel-extra">Walk in Step 0</span>`
              : "";

            let bodyHtml = "";
            let tagsHtml = "";
            if (!e.walkthrough) {
              tagsHtml = `<span class="rel-badge rel-missing">No walkthrough section</span>${walkBadge}`;
              if (e.uiFiles.length > 0) {
                bodyHtml = `<div class="rel-meta">Touched UI files: <code>${escapeHtml(e.uiFiles.slice(0, 6).join(", "))}${e.uiFiles.length > 6 ? ", …" : ""}</code></div>`;
              }
            } else if (e.walkthrough.kind === "none") {
              tagsHtml = `<span class="rel-badge rel-none">Walkthrough: none</span>`;
              bodyHtml = `<div class="rel-meta">${escapeHtml(e.walkthrough.reason)}</div>`;
            } else {
              const journeys =
                e.walkthrough.domainJourneys.length > 0
                  ? e.walkthrough.domainJourneys
                      .map((jid) => `<span class="inv-pill">${escapeHtml(jid)}</span>`)
                      .join("")
                  : `<span class="rel-badge rel-none">Domain journeys: none</span>`;
              tagsHtml = `${journeys}${walkBadge}`;
              const whoLine = e.walkthrough.who
                ? `<div class="rel-who"><strong>Who:</strong> ${escapeHtml(e.walkthrough.who)}${e.walkthrough.setup ? ` · <strong>Setup:</strong> ${escapeHtml(e.walkthrough.setup)}` : ""}</div>`
                : "";
              bodyHtml = `${whoLine}<pre class="rel-prose">${escapeHtml(e.walkthrough.text)}</pre>`;
            }

            return `
            <div class="rel-item">
              <div class="rel-item-head">
                <div>${prLink}</div>
                <div class="rel-tags">${tagsHtml}</div>
              </div>
              ${bodyHtml}
            </div>`;
          })
          .join("")}</div>`;

  return `
  <section class="rel-section">
    <div class="rel-head">
      <div>
        <h2 style="margin:0;font-size:16px;">Changes on the Screens in This Release</h2>
        <div style="font-size:12px;color:var(--muted);margin-top:2px;">Merged UI / PDF / Mail PRs since <code>${escapeHtml(summary.sinceRef)}</code> (${summary.entries.length} PR${summary.entries.length === 1 ? "" : "s"})</div>
      </div>
    </div>
    ${itemsHtml}
  </section>`;
}

export function loadDomainJourneys(domainDir: string): DossierJourneyRecord[] {
  const byId = new Map<string, DossierJourneyRecord>();

  // Legacy per-suite files first (`checkout-journeys.json`, `admin-journeys.json`, etc.).
  if (existsSync(domainDir)) {
    const legacyFiles = readdirSync(domainDir)
      .filter((f) => f.endsWith("-journeys.json"))
      .sort();
    for (const file of legacyFiles) {
      const parsed = JSON.parse(readFileSync(join(domainDir, file), "utf-8")) as DossierJourneyRecord[];
      for (const j of parsed) byId.set(j.id, j);
    }
  }

  // Unified `journeys.json` takes precedence if both exist.
  const unifiedPath = join(domainDir, "journeys.json");
  if (existsSync(unifiedPath)) {
    const parsed = JSON.parse(readFileSync(unifiedPath, "utf-8")) as DossierJourneyRecord[];
    for (const j of parsed) byId.set(j.id, j);
  }

  return [...byId.values()];
}

export const DELIVERABLE_AND_ZOOM_CSS = `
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
.mail-png-wrap { margin-top: 10px; }
#zoom-modal { display: none; position: fixed; inset: 0; background: rgba(2,6,23,0.88); z-index: 50; align-items: center; justify-content: center; flex-direction: column; padding: 20px; cursor: zoom-out; }
#zoom-modal.open { display: flex; }
#zoom-modal img { max-width: 95vw; max-height: 86vh; border-radius: 8px; box-shadow: 0 20px 50px rgba(0,0,0,0.6); background: white; }
#zoom-caption { margin-top: 10px; font-size: 13px; color: var(--text); font-weight: 600; }
`;

export const ZOOM_MODAL_HTML_AND_SCRIPT = `
  <div id="zoom-modal">
    <img id="zoom-img" src="" alt="Zoomed artifact" />
    <div id="zoom-caption"></div>
  </div>
  <script>
    function openZoom(src, caption) {
      document.getElementById('zoom-img').src = src;
      document.getElementById('zoom-caption').textContent = caption;
      document.getElementById('zoom-modal').classList.add('open');
    }
    document.getElementById('zoom-modal')?.addEventListener('click', function () {
      this.classList.remove('open');
    });
    document.addEventListener('click', function (event) {
      const target = event.target instanceof Element ? event.target : null;
      const zoomEl = target ? target.closest('[data-zoom-src]') : null;
      if (zoomEl) {
        event.preventDefault();
        openZoom(
          zoomEl.getAttribute('data-zoom-src') || '',
          zoomEl.getAttribute('data-zoom-caption') || '',
        );
      }
    });
  </script>`;

export const RELEASE_DELTA_CSS = `
.rel-section { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px; margin-bottom: 18px; }
.rel-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
.rel-list { display: flex; flex-direction: column; gap: 10px; }
.rel-item { background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; }
.rel-item-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
.rel-pr-link { color: var(--accent); font-weight: 700; font-size: 14px; text-decoration: none; }
.rel-pr-link:hover { text-decoration: underline; }
.rel-tags { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.rel-badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
.rel-extra { border-color: rgba(245,158,11,0.5); background: rgba(245,158,11,0.14); color: #fcd34d; }
.rel-missing { border-color: rgba(239,68,68,0.5); background: rgba(239,68,68,0.12); color: #fca5a5; }
.rel-none { background: rgba(148,163,184,0.12); }
.rel-who { font-size: 12.5px; color: var(--text); margin-top: 6px; }
.rel-meta { font-size: 12.5px; color: var(--muted); margin-top: 6px; }
.rel-prose { margin: 8px 0 0; font-family: system-ui, -apple-system, sans-serif; font-size: 12.5px; color: var(--muted); white-space: pre-wrap; background: rgba(255,255,255,0.02); padding: 8px 10px; border-radius: 6px; border: 1px solid rgba(51,65,85,0.5); }
`;

export function compileDomainDossierHtml(opts: {
  dossierDir: string;
  domainId?: string;
  propertyRuns: number;
  propertyDurationMs?: number;
  gitSha: string;
  domainTitle?: string;
  charterPath?: string;
  releaseSummary?: ReleaseWalkthroughSummary | null;
  stepZero?: StepZeroRecording | null;
  outFileName?: string;
}): string {
  const {
    dossierDir,
    domainId = "billing",
    propertyRuns,
    propertyDurationMs,
    gitSha,
    domainTitle = "Billing & Checkout Settlement",
    charterPath = "docs/domains/billing.md",
    releaseSummary = null,
    stepZero = null,
    outFileName = `${domainId}-dossier.html`,
  } = opts;

  const verdictPath = join(dossierDir, "verdict.json");
  const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
    ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
    : null;

  const journeys = loadDomainJourneys(dossierDir);

  const tabsHtml = journeys
    .map(
      (j, idx) => `
      <button type="button" data-tab="${escapeHtml(j.id)}" id="tab-${escapeHtml(j.id)}"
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

      const videoBlock = j.videoFile
        ? (() => {
            const uri = toDataUri(dossierDir, j.videoFile, "video/webm");
            return uri
              ? `<div style="margin-bottom:16px;"><video src="${uri}" controls muted playsinline style="max-width:860px;width:100%;border-radius:10px;border:1px solid var(--border);"></video></div>`
              : "";
          })()
        : "";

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
            <img src="${uri}" alt="${escapeHtml(s.title)}" class="shot-img" data-zoom-src="${escapeHtml(uri)}" data-zoom-caption="${escapeHtml(`${j.id} · ${s.title}`)}" />
          </div>`;
        })
        .join("\n");

      const deliverablesHtml = j.deliverables
        .map((d) => renderDeliverableBlockHtml(d, (rel) => toDataUri(dossierDir, rel)))
        .join("\n");

      return `
      <section id="panel-${escapeHtml(j.id)}" class="journey-panel ${idx === 0 ? "" : "hidden"}">
        <div class="j-banner">
          <div>
            <h2>${escapeHtml(j.id)} — ${escapeHtml(j.title)}</h2>
            <p class="j-sub">${escapeHtml(j.actorAndChannel)} · ${escapeHtml(j.summary)}</p>
          </div>
          <div class="inv-list">${invBadges}</div>
        </div>

        ${videoBlock}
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
  <title>${escapeHtml(domainTitle)} — Verification Dossier — OWW</title>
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
    .mail-png-wrap { margin-top: 10px; }
    #zoom-modal { display: none; position: fixed; inset: 0; background: rgba(2,6,23,0.88); z-index: 50; align-items: center; justify-content: center; flex-direction: column; padding: 20px; cursor: zoom-out; }
    #zoom-modal.open { display: flex; }
    #zoom-modal img { max-width: 95vw; max-height: 86vh; border-radius: 8px; box-shadow: 0 20px 50px rgba(0,0,0,0.6); background: white; }
    #zoom-caption { margin-top: 10px; font-size: 13px; color: var(--text); font-weight: 600; }
    ${RELEASE_DELTA_CSS}
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(domainTitle)} — Full-Seam Verification Dossier</h1>
      <div class="sub">Charter: <code>${escapeHtml(charterPath)}</code> · Commit <code>${escapeHtml(gitSha)}</code> · Click any screen or PDF page to inspect full size</div>
    </div>
    <div class="receipt-badges">
      <span class="rbadge">Stateful Property Suite (${propertyRuns} random sequences${propertyDurationMs != null ? ` · ${(propertyDurationMs / 1000).toFixed(1)}s` : ""})</span>
      <span class="rbadge">${journeys.length} Frequent Visual Journeys (Real Rules + Functions + Storage PDFs + Mail)</span>
    </div>
  </header>

  ${
    stepZero || releaseSummary
      ? `<div style="max-width:1440px;margin:0 auto;padding:20px 24px 0;">${renderStepZeroHtml(stepZero, releaseSummary)}${renderReleaseDeltaHtml(releaseSummary)}</div>`
      : ""
  }
  <nav class="tabs">${tabsHtml}</nav>
  <main>${renderVerdictBannerHtml(verdict)}${panelsHtml}</main>

  <div id="zoom-modal">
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
    document.getElementById('zoom-modal')?.addEventListener('click', function () {
      this.classList.remove('open');
    });
    document.addEventListener('click', function (event) {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const zoomEl = target.closest('[data-zoom-src]');
      if (zoomEl) {
        event.preventDefault();
        openZoom(
          zoomEl.getAttribute('data-zoom-src') || '',
          zoomEl.getAttribute('data-zoom-caption') || '',
        );
        return;
      }
      const tabEl = target.closest('[data-tab]');
      if (tabEl) {
        selectTab(tabEl.getAttribute('data-tab') || '');
      }
    });
  </script>
</body>
</html>`;

  const outPath = join(dossierDir, outFileName);
  writeFileSync(outPath, html);
  return outPath;
}
