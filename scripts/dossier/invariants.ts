// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Runs the invariant suites of the registered domains and records the outcome
 * in `.dossier/invariants.json`, so that the release report can only claim a
 * test result that really exists.
 *
 * Usage: npm run dossier:invariants [-- <domainId> …]
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { InvariantResult } from "../verify/types.ts";
import { DOSSIER_DOMAINS, findDossierDomain } from "./registry.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const FILE = "invariants.json";

/** An unreadable file counts as "not run": the report must never guess a pass. */
export function readInvariantResults(dossierRootDir: string): InvariantResult[] {
  const path = join(dossierRootDir, FILE);
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return Array.isArray(parsed) ? (parsed as InvariantResult[]) : [];
  } catch {
    return [];
  }
}

export function recordInvariantResult(dossierRootDir: string, result: InvariantResult): void {
  mkdirSync(dossierRootDir, { recursive: true });
  const others = readInvariantResults(dossierRootDir).filter((r) => r.domainId !== result.domainId);
  writeFileSync(
    join(dossierRootDir, FILE),
    JSON.stringify([...others, result], null, 2) + "\n",
  );
}

/**
 * Whether tests really ran. 75 means that all port blocks are held
 * (`port-block.ts`), 128 and more or no status that the run was stopped.
 */
export function outcomeOf(status: number | null): "passed" | "failed" | "not-run" {
  if (status === 0) return "passed";
  return status === null || status === 75 || status >= 128 ? "not-run" : "failed";
}

function main(ids: string[]): void {
  const domains = ids.length
    ? ids.map((id) => {
        const domain = findDossierDomain(id);
        if (!domain) throw new Error(`Unknown domain "${id}"`);
        return domain;
      })
    : DOSSIER_DOMAINS;
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf-8" }).trim();
  const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: ROOT,
    encoding: "utf-8",
  }).trim();
  if (dirty) {
    throw new Error("Uncommitted changes: a result would not be about HEAD. Commit them first.");
  }
  for (const domain of domains) {
    const start = Date.now();
    const run = spawnSync("npm", ["run", domain.invariantScript], { cwd: ROOT, stdio: "inherit" });
    const outcome = outcomeOf(run.status);
    if (outcome === "not-run") {
      console.error(`${domain.domainId}: tests did not run (status ${run.status}); nothing recorded.`);
      process.exitCode = run.status ?? 1;
      continue;
    }
    const passed = outcome === "passed";
    recordInvariantResult(resolve(ROOT, ".dossier"), {
      domainId: domain.domainId,
      commit,
      passed,
      durationMs: Date.now() - start,
      finishedAt: new Date().toISOString(),
    });
    if (!passed) process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
