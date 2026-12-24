// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Executes a single Playwright dossier leg inside an isolated port-block +
 * Firebase emulator suite, or prints the dynamic CI matrix (`--list-json`).
 *
 * Usage:
 *   npx tsx scripts/run-dossier-leg.ts --list-json
 *   npx tsx scripts/run-dossier-leg.ts --leg billing-checkout
 */

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DOSSIER_LEGS, findDossierLeg, type DossierLegSpec } from "./dossier/registry.ts";

const ROOT = resolve(import.meta.dirname, "..");

export function buildDossierLegEnv(
  leg: DossierLegSpec,
  dossierRootDir: string,
): { env: NodeJS.ProcessEnv; patchFunctionsEnvCmd: string } {
  const domainDir = resolve(dossierRootDir, leg.domainId);
  mkdirSync(join(domainDir, "assets"), { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPERATIONS_CONFIG_DIR: "/nonexistent",
    BILLING_DOSSIER_DIR: domainDir,
    DOSSIER_DOMAIN_DIR: domainDir,
    FUNCTIONS_EMULATOR: "true",
    GCLOUD_PROJECT: "oww-maco",
    FIREBASE_CONFIG: JSON.stringify({
      projectId: "oww-maco",
      storageBucket: "oww-maco.firebasestorage.app",
    }),
    PAYMENT_IBAN: "CH93 0076 2011 6238 5295 7",
    PAYMENT_RECIPIENT_NAME: "Offene Werkstatt Wädenswil",
    PAYMENT_RECIPIENT_STREET: "Seestrasse 109",
    PAYMENT_RECIPIENT_POSTAL_CODE: "8820",
    PAYMENT_RECIPIENT_CITY: "Wädenswil",
    PAYMENT_RECIPIENT_COUNTRY: "CH",
    PAYMENT_CURRENCY: "CHF",
    WALLEE_SPACE_ID: "100",
    WALLEE_USER_ID: "200",
    WALLEE_TERMINAL_ID: "300",
    WALLEE_REFERENCE_PREFIX: "P",
  };

  const patchFunctionsEnvCmd =
    "sed -i " +
    '-e "s|^LOGIN_ALLOWED_ORIGINS=.*|LOGIN_ALLOWED_ORIGINS=https://localhost:5288,https://localhost:5289|" ' +
    '-e "s|^CHECKOUT_DOMAIN=.*|CHECKOUT_DOMAIN=localhost:5288|" ' +
    '-e "s/^PAYMENT_METHODS_KIOSK=.*/PAYMENT_METHODS_KIOSK=wallee_terminal,rechnung,monthly,raisenow/" ' +
    '-e "s/^PAYMENT_IBAN=.*/PAYMENT_IBAN=CH93 0076 2011 6238 5295 7/" ' +
    '-e "s/^PAYMENT_RECIPIENT_NAME=.*/PAYMENT_RECIPIENT_NAME=Offene Werkstatt Wädenswil/" ' +
    '-e "s/^PAYMENT_RECIPIENT_STREET=.*/PAYMENT_RECIPIENT_STREET=Seestrasse 109/" ' +
    '-e "s/^PAYMENT_RECIPIENT_POSTAL_CODE=.*/PAYMENT_RECIPIENT_POSTAL_CODE=8820/" ' +
    '-e "s/^PAYMENT_RECIPIENT_CITY=.*/PAYMENT_RECIPIENT_CITY=Wädenswil/" ' +
    "functions/.env.local";

  return { env, patchFunctionsEnvCmd };
}

export function runDossierLeg(
  legId: string,
  dossierRootDir: string = resolve(ROOT, ".dossier"),
): void {
  const leg = findDossierLeg(legId);
  if (!leg) {
    const known = DOSSIER_LEGS.map((l) => l.legId).join(", ");
    throw new Error(`Unknown dossier leg "${legId}" (known: ${known})`);
  }

  const { env, patchFunctionsEnvCmd } = buildDossierLegEnv(leg, dossierRootDir);
  console.log(`==> Running dossier leg "${leg.legId}" (web/apps/${leg.app})...`);

  const res = spawnSync(
    "npx",
    [
      "tsx",
      "scripts/port-block.ts",
      "--",
      "bash",
      "-c",
      `${patchFunctionsEnvCmd} && ` +
        'scripts/emulator-exec.sh --config "$FIREBASE_E2E_CONFIG" --only firestore,auth,functions,storage ' +
        `"cd web/apps/${leg.app} && npx playwright test -c ${leg.playwrightConfig}"`,
    ],
    { cwd: ROOT, stdio: "inherit", env },
  );
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      "list-json": { type: "boolean", default: false },
      leg: { type: "string" },
      "out-dir": { type: "string" },
    },
    strict: true,
  });

  if (values["list-json"]) {
    const matrix = DOSSIER_LEGS.map(({ legId, domainId, app }) => ({
      legId,
      domainId,
      app,
    }));
    process.stdout.write(JSON.stringify(matrix) + "\n");
    return;
  }

  if (!values.leg) {
    console.error("Usage: npx tsx scripts/run-dossier-leg.ts --list-json | --leg <legId>");
    process.exit(2);
  }

  const outDir = resolve(ROOT, values["out-dir"] ?? ".dossier");
  runDossierLeg(values.leg, outDir);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
