// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Local convenience runner for the Billing & Checkout Settlement verification slice:
 *   1. Builds `@oww/shared` + `functions/`
 *   2. Runs `fast-check` stateful invariant verification (`BIL-INV-1..9`)
 *   3. Runs `billing-checkout` (`BIL-J1..J4`) & `billing-admin` (`BIL-J5`) legs
 *   4. Compiles `.dossier/billing/billing-dossier.html` + `.dossier/release-dossier.html`
 *
 * In CI before deploy, `.github/workflows/dossiers.yml` fans steps 2 & 3 out in
 * parallel across separate runners via `scripts/run-dossier-leg.ts` and assembles
 * with `scripts/compile-release-dossier.ts`.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { compileReleaseDossier } from "./compile-release-dossier.ts";
import { runDossierLeg } from "./run-dossier-leg.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DOSSIER_ROOT = resolve(ROOT, ".dossier");
const BILLING_DIR = resolve(DOSSIER_ROOT, "billing");
const PROPERTY_RUNS = Number(process.env.BILLING_PROPERTY_RUNS ?? "20");

function runChecked(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", env });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function main(): void {
  rmSync(BILLING_DIR, { recursive: true, force: true });

  const gitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: ROOT,
    encoding: "utf-8",
  }).trim();

  console.log("==> [1/4] Building @oww/shared + Cloud Functions...");
  runChecked("npm", ["--prefix", "functions", "run", "build"]);

  console.log(
    `==> [2/4] Running fast-check Stateful Invariant Suite (${PROPERTY_RUNS} sequences, BIL-INV-1..9)...`,
  );
  const propStart = Date.now();
  runChecked(
    "npx",
    [
      "tsx",
      "scripts/port-block.ts",
      "--",
      "bash",
      "-c",
      'firebase emulators:exec --project oww-maco --config "$FIREBASE_E2E_CONFIG" --only firestore,auth,storage "cd functions && npx mocha --timeout 120000 lib/test/integration/billing-invariants.property.test.js"',
    ],
    {
      ...process.env,
      OPERATIONS_CONFIG_DIR: "/nonexistent",
      BILLING_PROPERTY_RUNS: String(PROPERTY_RUNS),
    },
  );
  const propertyDurationMs = Date.now() - propStart;

  console.log("==> [3/4] Running Full-Seam Visual Journeys BIL-J1..J4 (@oww/checkout)...");
  runDossierLeg("billing-checkout", DOSSIER_ROOT);

  console.log("==> [4/4] Running Full-Seam Visual Journey BIL-J5 (@oww/admin)...");
  runDossierLeg("billing-admin", DOSSIER_ROOT);

  const summary = compileReleaseDossier({
    dossierRootDir: DOSSIER_ROOT,
    gitSha,
    propertyRuns: PROPERTY_RUNS,
    propertyDurationMs,
  });

  console.log(`\n✅ Billing Verification Dossier ready: ${resolve(BILLING_DIR, "billing-dossier.html")}`);
  console.log(`   Release Dossier index: ${summary.releaseHtmlPath}`);
}

main();
