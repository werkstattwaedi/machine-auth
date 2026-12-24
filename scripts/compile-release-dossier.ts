// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Compiles all generated domain dossiers under `.dossier/<domainId>/` into:
 *   1. Per-domain `.dossier/<domainId>/<domainId>-dossier.html`
 *   2. Unified pre-deploy `.dossier/release-dossier.html` + `.dossier/manifest.json`
 *   3. `.dossier/verified-head.json` once every registered domain carries a
 *      `verdict.json` from `/verify-dossiers` for the target commit.
 *
 * Usage:
 *   npx tsx scripts/compile-release-dossier.ts [--dir .dossier] [--commit <sha>] [--property-runs 20]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  compileBillingDossierHtml,
  renderVerdictBannerHtml,
  type DossierDomainVerdict,
  type DossierJourneyRecord,
} from "./dossier/billing-dossier-lib.ts";
import { DOSSIER_DOMAINS } from "./dossier/registry.ts";

const ROOT = resolve(import.meta.dirname, "..");

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface ReleaseDossierSummary {
  releaseHtmlPath: string;
  manifestPath: string;
  verifiedHeadPath: string | null;
}

export function compileReleaseDossier(opts: {
  dossierRootDir?: string;
  gitSha?: string;
  propertyRuns?: number;
  propertyDurationMs?: number;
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

    const journeys: DossierJourneyRecord[] = [];
    for (const leg of domain.legs) {
      const suitePath = join(domainDir, `${leg.suiteName}-journeys.json`);
      if (existsSync(suitePath)) {
        journeys.push(
          ...(JSON.parse(readFileSync(suitePath, "utf-8")) as DossierJourneyRecord[]),
        );
      }
    }
    if (journeys.length === 0) continue;

    const domainHtmlPath = compileBillingDossierHtml({
      dossierDir: domainDir,
      propertyRuns,
      propertyDurationMs: opts.propertyDurationMs,
      gitSha,
      domainTitle: domain.title,
      charterPath: domain.charterPath,
    });
    // Also write `<domainId>-dossier.html` alias if domainId !== "billing"
    const canonicalName = `${domain.domainId}-dossier.html`;
    const canonicalPath = join(domainDir, canonicalName);
    if (canonicalPath !== domainHtmlPath) {
      writeFileSync(canonicalPath, readFileSync(domainHtmlPath));
    }

    const verdictPath = join(domainDir, "verdict.json");
    const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
      ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
      : null;

    const pngSet = new Set<string>();
    for (const j of journeys) {
      for (const s of j.steps) pngSet.add(`${domain.domainId}/${s.imageFile}`);
      for (const d of j.deliverables) {
        for (const pf of d.pdfPageFiles) pngSet.add(`${domain.domainId}/${pf}`);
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
    })),
  };
  const manifestPath = join(dossierRootDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  // If every registered domain is present AND audited for this commit, stamp verified-head.json
  let verifiedHeadPath: string | null = null;
  const allDomainsPresent = DOSSIER_DOMAINS.every((reg) =>
    domainEntries.some((d) => d.domainId === reg.domainId && d.verdict !== null),
  );
  if (allDomainsPresent && domainEntries.length > 0) {
    const worstVerdict = domainEntries.some((d) => d.verdict?.verdict === "NOT OK")
      ? "NOT OK"
      : domainEntries.some((d) => d.verdict?.verdict === "OK with remarks")
        ? "OK with remarks"
        : "OK to deploy";
    verifiedHeadPath = join(dossierRootDir, "verified-head.json");
    writeFileSync(
      verifiedHeadPath,
      JSON.stringify(
        {
          commit: fullSha,
          shortCommit: gitSha,
          verdict: worstVerdict,
          verifiedAt: new Date().toISOString(),
          domains: domainEntries.map((d) => ({
            domainId: d.domainId,
            verdict: d.verdict!.verdict,
          })),
        },
        null,
        2,
      ) + "\n",
    );
  }

  // Build unified multi-domain `release-dossier.html` (embeds single domain directly or domain switcher + iframe/cards)
  const releaseHtmlPath = join(dossierRootDir, "release-dossier.html");
  if (domainEntries.length === 1) {
    // Single domain: copy the self-contained single-file HTML straight to release-dossier.html too!
    const singleHtml = join(dossierRootDir, domainEntries[0].domainHtmlRel);
    writeFileSync(releaseHtmlPath, readFileSync(singleHtml));
  } else {
    const cards = domainEntries
      .map((d) => {
        const vBadge = d.verdict
          ? `<span class="vpill">${escapeHtml(d.verdict.verdict)}</span>`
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
              <a href="${escapeHtml(d.domainHtmlRel)}" class="open-btn">Open Domain Dossier →</a>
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
    :root { --bg:#0f172a; --surface:#1e293b; --border:#334155; --text:#f1f5f9; --muted:#94a3b8; --accent:#38bdf8; }
    body { margin:0; font-family:system-ui,sans-serif; background:var(--bg); color:var(--text); padding:28px; }
    .wrap { max-width:1100px; margin:0 auto; }
    .dcard { background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:18px 20px; margin-top:16px; }
    .dhead { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; }
    .dhead h2 { margin:0; font-size:18px; }
    .dsub { font-size:13px; color:var(--muted); margin-top:4px; }
    .vpill { font-size:12px; font-weight:700; padding:5px 10px; border-radius:999px; background:rgba(34,197,94,0.15); color:#86efac; border:1px solid rgba(34,197,94,0.4); }
    .vpill.pending { background:rgba(148,163,184,0.15); color:var(--muted); border-color:var(--border); }
    .open-btn { text-decoration:none; background:#0284c7; color:white; font-weight:600; font-size:13px; padding:8px 14px; border-radius:8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Pre-Deploy Release Verification Dossier</h1>
    <p style="color:var(--muted);">Commit <code>${escapeHtml(gitSha)}</code> · ${domainEntries.length} verified domain slices</p>
    ${cards}
  </div>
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
    },
    strict: true,
  });

  const res = compileReleaseDossier({
    dossierRootDir: values.dir,
    gitSha: values.commit,
    propertyRuns: Number(values["property-runs"] ?? "20"),
  });
  console.log(`✅ Compiled release dossier: ${res.releaseHtmlPath}`);
  console.log(`   Manifest: ${res.manifestPath}`);
  if (res.verifiedHeadPath) {
    console.log(`   Verified HEAD receipt: ${res.verifiedHeadPath}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
