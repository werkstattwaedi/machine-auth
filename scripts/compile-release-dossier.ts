// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Compiles the recordings under `.dossier/` into:
 *   1. `.dossier/release-dossier.html`, the one release report of all domains
 *   2. `.dossier/manifest.json`
 *   3. `.dossier/verified-head.json`, only when the report is an answer: all
 *      changes and registered domains recorded, reviewed and tested at the
 *      target commit
 *
 * Usage:
 *   npx tsx scripts/compile-release-dossier.ts [--dir .dossier] [--commit <sha>] [--release-json <path>]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readInvariantResults } from "./dossier/invariants.ts";
import { DOSSIER_DOMAINS } from "./dossier/registry.ts";
import {
  isDomainReviewOutdated,
  loadDomainJourneys,
  loadStepZeroRecording,
} from "./verify/render-html.ts";
import {
  assessRelease,
  buildReleaseReportHtml,
  type ReleaseReportInput,
} from "./verify/release-report.ts";
import type {
  DossierDomainVerdict,
  DossierJourneyRecord,
  LeftOutChange,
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

/** Written by hand, so a mistake in it is named instead of crashing somewhere later. */
function readLeftOut(path: string): LeftOutChange[] {
  if (!existsSync(path)) return [];
  const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
  const valid = (e: LeftOutChange | null) =>
    Number.isSafeInteger(e?.number) && typeof e?.reason === "string" && e.reason.trim() !== "";
  if (!Array.isArray(raw) || !raw.every(valid)) {
    throw new Error(`${path} must be a list of { "number": <PR>, "reason": "<why>" }`);
  }
  return raw as LeftOutChange[];
}

export function compileReleaseDossier(opts: {
  dossierRootDir?: string;
  gitSha?: string;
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
    journeys: DossierJourneyRecord[];
    verdict: DossierDomainVerdict | null;
    pngFiles: string[];
  }> = [];

  for (const domain of DOSSIER_DOMAINS) {
    const domainDir = join(dossierRootDir, domain.domainId);
    if (!existsSync(domainDir)) continue;

    const journeys = loadDomainJourneys(domainDir);
    if (journeys.length === 0) continue;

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
      journeys,
      verdict,
      pngFiles: [...pngSet],
    });
  }

  const manifest = {
    commit: fullSha,
    shortCommit: gitSha,
    generatedAt: new Date().toISOString(),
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

  const invariantResults = readInvariantResults(dossierRootDir);
  const report: ReleaseReportInput = {
    commit: gitSha.slice(0, 8),
    stepZero,
    stepZeroCurrent:
      commitMatches(
        stepZero?.verdict?.commit,
        gitSha,
        fullSha,
        join(dossierRootDir, "changes/verdict.json"),
      ) && !stepZero?.verdictOutdated,
    changesFolder: existsSync(join(dossierRootDir, "changes")),
    releaseSummary,
    releaseSummaryCurrent:
      releaseSummary?.commit === undefined || commitMatches(releaseSummary.commit, gitSha, fullSha),
    leftOut: readLeftOut(join(dossierRootDir, "left-out.json")),
    domains: DOSSIER_DOMAINS.map((reg) => {
      const entry = domainEntries.find((d) => d.domainId === reg.domainId);
      const invariants = invariantResults.find((r) => r.domainId === reg.domainId) ?? null;
      const verdictOutdated = isDomainReviewOutdated(join(dossierRootDir, reg.domainId));
      return {
        domainId: reg.domainId,
        title: reg.title,
        charterPath: reg.charterPath,
        dir: join(dossierRootDir, reg.domainId),
        journeys: entry?.journeys ?? [],
        verdict: entry?.verdict ?? null,
        verdictOutdated,
        verdictCurrent:
          commitMatches(
            entry?.verdict?.commit,
            gitSha,
            fullSha,
            join(dossierRootDir, reg.domainId, "verdict.json"),
          ) && !verdictOutdated,
        invariants,
        invariantsCurrent: commitMatches(invariants?.commit, gitSha, fullSha),
      };
    }),
  };
  const releaseHtmlPath = join(dossierRootDir, "release-dossier.html");
  writeFileSync(releaseHtmlPath, buildReleaseReportHtml(report));

  // The receipt says what the report says, and exists only when that is an
  // answer: everything recorded, reviewed and tested at this commit.
  const status = assessRelease(report);
  const candidateReceiptPath = join(dossierRootDir, "verified-head.json");
  const testsFailed = report.domains.some((d) => d.invariantsCurrent && !d.invariants?.passed);
  let verifiedHeadPath: string | null = null;
  if (status.gaps.length === 0 && !testsFailed) {
    verifiedHeadPath = candidateReceiptPath;
    writeFileSync(
      verifiedHeadPath,
      JSON.stringify(
        {
          commit: fullSha,
          shortCommit: gitSha,
          verdict: status.label,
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

  return { releaseHtmlPath, manifestPath, verifiedHeadPath };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      dir: { type: "string", default: ".dossier" },
      commit: { type: "string" },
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
