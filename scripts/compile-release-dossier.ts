// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Compiles all generated domain dossiers under `.dossier/<domainId>/` into:
 *   1. Per-domain `.dossier/<domainId>/<domainId>-dossier.html`
 *   2. Unified pre-deploy `.dossier/release-dossier.html` + `.dossier/manifest.json`
 *   3. `.dossier/verified-head.json` once every registered domain in
 *      `DOSSIER_DOMAINS` carries a `verdict.json` matching the target commit.
 *
 * Usage:
 *   npx tsx scripts/compile-release-dossier.ts [--dir .dossier] [--commit <sha>] [--property-runs 20] [--release-json <path>]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DOSSIER_DOMAINS } from "./dossier/registry.ts";
import {
  compileDomainDossierHtml,
  DELIVERABLE_AND_ZOOM_CSS,
  escapeHtml,
  loadDomainJourneys,
  loadStepZeroRecording,
  RELEASE_DELTA_CSS,
  renderReleaseDeltaHtml,
  renderStepZeroHtml,
  renderVerdictBannerHtml,
  ZOOM_MODAL_HTML_AND_SCRIPT,
} from "./verify/render-html.ts";
import type {
  DossierDomainVerdict,
  DossierJourneyRecord,
  ReleaseWalkthroughSummary,
} from "./verify/types.ts";

const ROOT = resolve(import.meta.dirname, "..");

export interface ReleaseDossierSummary {
  releaseHtmlPath: string;
  manifestPath: string;
  verifiedHeadPath: string | null;
}

function commitMatches(
  verdictCommit: string | undefined,
  gitSha: string,
  fullSha: string,
  verdictPathHint?: string,
): boolean {
  if (!verdictCommit) return false;
  if (verdictCommit.trim().toUpperCase() === "HEAD") {
    if (verdictPathHint) {
      console.warn(
        `[compile-release-dossier] Warning: ${verdictPathHint} has literal commit "HEAD" instead of a hex git SHA; withholding verified-head.json`,
      );
    }
    return false;
  }
  return (
    verdictCommit === fullSha ||
    verdictCommit === gitSha ||
    fullSha.startsWith(verdictCommit) ||
    verdictCommit.startsWith(gitSha)
  );
}

export function compileReleaseDossier(opts: {
  dossierRootDir?: string;
  gitSha?: string;
  propertyRuns?: number;
  propertyDurationMs?: number;
  releaseSummary?: ReleaseWalkthroughSummary | null;
} = {}): ReleaseDossierSummary {
  const dossierRootDir = resolve(ROOT, opts.dossierRootDir ?? ".dossier");
  mkdirSync(dossierRootDir, { recursive: true });

  const gitSha =
    opts.gitSha ??
    execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: ROOT,
      encoding: "utf-8",
    }).trim();
  const fullSha = (() => {
    try {
      return execFileSync("git", ["rev-parse", "--verify", "--quiet", `${gitSha}^{commit}`], {
        cwd: ROOT,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return gitSha;
    }
  })();
  const propertyRuns = opts.propertyRuns ?? 20;

  const releaseSummaryPath = join(dossierRootDir, "release-walkthroughs.json");
  const releaseSummary: ReleaseWalkthroughSummary | null =
    opts.releaseSummary !== undefined
      ? opts.releaseSummary
      : existsSync(releaseSummaryPath)
        ? (JSON.parse(readFileSync(releaseSummaryPath, "utf-8")) as ReleaseWalkthroughSummary)
        : null;
  const stepZero = loadStepZeroRecording(dossierRootDir);

  const domainEntries: Array<{
    domainId: string;
    title: string;
    charterPath: string;
    domainHtmlRel: string;
    journeys: DossierJourneyRecord[];
    verdict: DossierDomainVerdict | null;
    pngFiles: string[];
  }> = [];

  for (const domain of DOSSIER_DOMAINS) {
    const domainDir = join(dossierRootDir, domain.domainId);
    if (!existsSync(domainDir)) continue;

    const journeys = loadDomainJourneys(domainDir);
    if (journeys.length === 0) continue;

    const canonicalName = `${domain.domainId}-dossier.html`;
    compileDomainDossierHtml({
      dossierDir: domainDir,
      domainId: domain.domainId,
      propertyRuns,
      propertyDurationMs: opts.propertyDurationMs,
      gitSha,
      domainTitle: domain.title,
      charterPath: domain.charterPath,
      outFileName: canonicalName,
    });

    const verdictPath = join(domainDir, "verdict.json");
    const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
      ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
      : null;

    const pngSet = new Set<string>();
    for (const j of journeys) {
      for (const s of j.steps) pngSet.add(`${domain.domainId}/${s.imageFile}`);
      for (const d of j.deliverables) {
        for (const pf of d.pdfPageFiles) pngSet.add(`${domain.domainId}/${pf}`);
        if (d.mail?.imageFile) pngSet.add(`${domain.domainId}/${d.mail.imageFile}`);
      }
    }

    domainEntries.push({
      domainId: domain.domainId,
      title: domain.title,
      charterPath: domain.charterPath,
      domainHtmlRel: `${domain.domainId}/${canonicalName}`,
      journeys,
      verdict,
      pngFiles: [...pngSet],
    });
  }

  const manifest = {
    commit: fullSha,
    shortCommit: gitSha,
    generatedAt: new Date().toISOString(),
    propertyRuns,
    ...(releaseSummary
      ? {
          releaseDelta: {
            sinceRef: releaseSummary.sinceRef,
            prCount: releaseSummary.entries.length,
            walkPrs: releaseSummary.entries
              .filter((e) => e.needsReleaseWalk)
              .map((e) => e.number),
          },
        }
      : {}),
    ...(stepZero
      ? {
          stepZero: {
            stepCount: stepZero.manifest.steps.length,
            prs: stepZero.prs,
            pngCount: stepZero.pngFiles.length,
            pngFiles: stepZero.pngFiles,
            verdict: stepZero.verdict?.verdict ?? null,
            verdictCommit: stepZero.verdict?.commit ?? null,
          },
        }
      : {}),
    domains: domainEntries.map((d) => ({
      domainId: d.domainId,
      title: d.title,
      charterPath: d.charterPath,
      domainHtml: d.domainHtmlRel,
      journeyIds: d.journeys.map((j) => j.id),
      journeyCount: d.journeys.length,
      deliverableCount: d.journeys.reduce((acc, j) => acc + j.deliverables.length, 0),
      pngCount: d.pngFiles.length,
      pngFiles: d.pngFiles,
      verdict: d.verdict?.verdict ?? null,
      verdictCommit: d.verdict?.commit ?? null,
    })),
  };
  const manifestPath = join(dossierRootDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  // Stamp verified-head.json only when EVERY registered domain is present AND
  // carries a verdict matching the target commit (plus Step 0's verdict when
  // `.dossier/changes/` exists — an incomplete/unflushed `.dossier/changes/`
  // directory also withholds `verified-head.json`).
  const candidateReceiptPath = join(dossierRootDir, "verified-head.json");
  let verifiedHeadPath: string | null = null;
  const hasChangesDir = existsSync(join(dossierRootDir, "changes"));
  const stepZeroVerifiedForCommit =
    !hasChangesDir ||
    (stepZero !== null &&
      stepZero.manifest.steps.length > 0 &&
      stepZero.verdict !== null &&
      commitMatches(
        stepZero.verdict.commit,
        gitSha,
        fullSha,
        join(dossierRootDir, "changes/verdict.json"),
      ));
  const allDomainsVerifiedForCommit =
    domainEntries.length > 0 &&
    stepZeroVerifiedForCommit &&
    DOSSIER_DOMAINS.every((reg) =>
      domainEntries.some(
        (d) =>
          d.domainId === reg.domainId &&
          d.verdict !== null &&
          commitMatches(
            d.verdict.commit,
            gitSha,
            fullSha,
            join(dossierRootDir, d.domainId, "verdict.json"),
          ),
      ),
    );
  if (allDomainsVerifiedForCommit) {
    const allVerdicts = [
      ...(stepZero?.verdict ? [stepZero.verdict.verdict] : []),
      ...domainEntries.map((d) => d.verdict!.verdict),
    ];
    const worstVerdict = allVerdicts.includes("NOT OK")
      ? "NOT OK"
      : allVerdicts.includes("OK with remarks")
        ? "OK with remarks"
        : "OK to deploy";
    verifiedHeadPath = candidateReceiptPath;
    writeFileSync(
      verifiedHeadPath,
      JSON.stringify(
        {
          commit: fullSha,
          shortCommit: gitSha,
          verdict: worstVerdict,
          verifiedAt: new Date().toISOString(),
          ...(stepZero?.verdict ? { stepZeroVerdict: stepZero.verdict.verdict } : {}),
          domains: domainEntries.map((d) => ({
            domainId: d.domainId,
            verdict: d.verdict!.verdict,
          })),
        },
        null,
        2,
      ) + "\n",
    );
  } else if (existsSync(candidateReceiptPath)) {
    rmSync(candidateReceiptPath, { force: true });
  }

  const releaseHtmlPath = join(dossierRootDir, "release-dossier.html");
  if (domainEntries.length === 1) {
    // Single domain: render self-contained single-file HTML directly into release-dossier.html,
    // embedding Step 0 first and the release delta section right above the domain tabs.
    const d = domainEntries[0];
    compileDomainDossierHtml({
      dossierDir: join(dossierRootDir, d.domainId),
      domainId: d.domainId,
      propertyRuns,
      propertyDurationMs: opts.propertyDurationMs,
      gitSha,
      domainTitle: d.title,
      charterPath: d.charterPath,
      releaseSummary,
      stepZero,
      outFileName: "../release-dossier.html",
    });
  } else {
    const cards = domainEntries
      .map((d) => {
        const vTone = !d.verdict
          ? "pending"
          : d.verdict.verdict === "OK to deploy"
            ? "ok"
            : d.verdict.verdict === "OK with remarks"
              ? "remarks"
              : "not-ok";
        const vBadge = d.verdict
          ? `<span class="vpill ${vTone}">${escapeHtml(d.verdict.verdict)}</span>`
          : `<span class="vpill pending">Pending /verify-dossiers audit</span>`;
        return `
        <div class="dcard">
          <div class="dhead">
            <div>
              <h2>${escapeHtml(d.title)} (<code>${escapeHtml(d.domainId)}</code>)</h2>
              <div class="dsub">Charter: <code>${escapeHtml(d.charterPath)}</code> · ${d.journeys.length} journeys · ${d.pngFiles.length} visual assets</div>
            </div>
            <div style="display:flex;gap:10px;align-items:center;">
              ${vBadge}
              <a href="${escapeHtml(d.domainHtmlRel)}" class="open-btn">Open Domain Dossier</a>
            </div>
          </div>
          ${renderVerdictBannerHtml(d.verdict)}
        </div>`;
      })
      .join("\n");

    writeFileSync(
      releaseHtmlPath,
      `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8" />
  <title>Pre-Deploy Release Verification Dossier (${escapeHtml(gitSha)})</title>
  <style>
    :root { --bg:#0f172a; --surface:#1e293b; --surface2:#0b1120; --border:#334155; --text:#f1f5f9; --muted:#94a3b8; --accent:#38bdf8; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); padding:28px; line-height:1.45; }
    .wrap { max-width:1100px; margin:0 auto; }
    .dcard { background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin-top:16px; }
    .dhead { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; }
    .dhead h2 { margin:0; font-size:18px; }
    .dsub { font-size:13px; color:var(--muted); margin-top:4px; }
    .vpill { font-size:12px; font-weight:700; padding:5px 10px; border-radius:999px; background:rgba(148,163,184,0.15); color:var(--muted); border:1px solid var(--border); }
    .vpill.ok { background:rgba(34,197,94,0.15); color:#86efac; border-color:rgba(34,197,94,0.4); }
    .vpill.remarks { background:rgba(245,158,11,0.15); color:#fcd34d; border-color:rgba(245,158,11,0.45); }
    .vpill.not-ok { background:rgba(239,68,68,0.15); color:#fca5a5; border-color:rgba(239,68,68,0.5); }
    .vpill.pending { background:rgba(148,163,184,0.15); color:var(--muted); border-color:var(--border); }
    .inv-pill { font-family:ui-monospace,monospace; font-size:11px; padding:3px 8px; border-radius:6px; background:rgba(56,189,248,0.14); border:1px solid rgba(56,189,248,0.35); color:var(--accent); }
    .open-btn { text-decoration:none; background:#0284c7; color:white; font-weight:600; font-size:13px; padding:8px 14px; border-radius:8px; }
    .steps-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); gap:14px; }
    .step-card { background:var(--surface2); border:1px solid var(--border); border-radius:10px; overflow:hidden; display:flex; flex-direction:column; }
    .step-head { padding:10px 12px; display:flex; gap:10px; align-items:flex-start; border-bottom:1px solid var(--border); }
    .step-num { width:22px; height:22px; border-radius:999px; background:#0284c7; color:white; font-size:12px; font-weight:700; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; }
    .step-title { font-size:13px; font-weight:700; }
    .shot-img { width:100%; height:auto; display:block; cursor:zoom-in; background:#fff; }
    ${DELIVERABLE_AND_ZOOM_CSS}
    ${RELEASE_DELTA_CSS}
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Pre-Deploy Release Verification Dossier</h1>
    <p style="color:var(--muted);">Commit <code>${escapeHtml(gitSha)}</code> · ${domainEntries.length} verified domain slices</p>
    ${renderStepZeroHtml(stepZero, releaseSummary)}
    ${renderReleaseDeltaHtml(releaseSummary)}
    ${cards}
  </div>
  ${ZOOM_MODAL_HTML_AND_SCRIPT}
</body>
</html>`,
    );
  }

  return { releaseHtmlPath, manifestPath, verifiedHeadPath };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      dir: { type: "string", default: ".dossier" },
      commit: { type: "string" },
      "property-runs": { type: "string", default: "20" },
      "release-json": { type: "string" },
    },
    strict: true,
  });

  const releaseSummary = values["release-json"]
    ? (JSON.parse(readFileSync(resolve(ROOT, values["release-json"]), "utf-8")) as ReleaseWalkthroughSummary)
    : undefined;

  const res = compileReleaseDossier({
    dossierRootDir: values.dir,
    gitSha: values.commit,
    propertyRuns: Number(values["property-runs"] ?? "20"),
    ...(releaseSummary !== undefined ? { releaseSummary } : {}),
  });
  console.log(`Compiled release dossier: ${res.releaseHtmlPath}`);
  console.log(`   Manifest: ${res.manifestPath}`);
  if (res.verifiedHeadPath) {
    console.log(`   Verified HEAD receipt: ${res.verifiedHeadPath}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
