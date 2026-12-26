// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Plays a throwaway walkthrough script (ADR-0059) against the emulators and
 * records it. How to write the script and what to do with the result:
 * `.agents/skills/walkthrough/SKILL.md`.
 *
 * `--stills` takes only the pictures: for a change that isn't a flow, and while
 * writing the script.
 *
 * Usage:
 *   npm run walkthrough -- --app checkout --script pay-online            # → .walkthrough/pay-online/after
 *   npm run walkthrough -- --app checkout --script pay-online --before ../wt-before
 *   npm run walkthrough -- --app checkout --script pay-online --stills --keep
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DOSSIER_LEGS } from "./dossier/registry.ts";
import { buildDossierLegEnv } from "./run-dossier-leg.ts";

const ROOT = resolve(import.meta.dirname, "..");
const APPS = ["checkout", "admin"] as const;
const USAGE =
  `Usage: npm run walkthrough -- --app ${APPS.join("|")} --script <name> ` +
  "[--before <checkout of the version before>] [--stills] [--keep]";

/** What the checkout of the earlier version needs to play today's script. */
function toolingFiles(app: string, script: string): string[] {
  return [
    `web/apps/${app}/e2e/${script}.walkthrough.ts`,
    `web/apps/${app}/playwright.walkthrough.config.ts`,
    "scripts/walkthrough",
    "scripts/dossier/billing-dossier-lib.ts",
  ];
}

function main(): void {
  const { values } = parseArgs({
    options: {
      app: { type: "string" },
      script: { type: "string" },
      before: { type: "string" },
      stills: { type: "boolean", default: false },
      keep: { type: "boolean", default: false },
    },
    strict: true,
  });
  const app = APPS.find((a) => a === values.app);
  const script = values.script?.replace(/\.walkthrough\.ts$/, "");
  if (!app || !script || !/^[\w-]+$/.test(script)) {
    console.error(USAGE);
    process.exit(2);
  }
  const source = `web/apps/${app}/e2e/${script}.walkthrough.ts`;
  if (!existsSync(join(ROOT, source))) {
    console.error(`${source} does not exist`);
    process.exit(2);
  }

  let root = ROOT;
  if (values.before) {
    root = resolve(values.before);
    if (!existsSync(join(root, "web/apps", app)) || realpathSync(root) === realpathSync(ROOT)) {
      console.error(`--before must be another checkout of this repository: ${root}`);
      process.exit(2);
    }
    for (const file of toolingFiles(app, script)) {
      cpSync(join(ROOT, file), join(root, file), { recursive: true });
    }
  }

  // The recording shows what the functions really do, PDFs included, and
  // nothing else builds them. Builds @oww/shared first.
  if (spawnSync("npm", ["--prefix", "functions", "run", "build"], { cwd: root, stdio: "inherit" }).status !== 0) {
    process.exit(1);
  }

  const dir = join(ROOT, ".walkthrough", script);
  // A verdict is about the recording it was given.
  for (const old of ["verdict.json", "page"]) rmSync(join(dir, old), { recursive: true, force: true });
  const out = join(dir, values.before ? "before" : "after");
  mkdirSync(out, { recursive: true });
  // The dossier leg of the app has the same environment: payment methods,
  // IBAN, allowed origins of its port.
  const leg = DOSSIER_LEGS.find((l) => l.app === app)!;
  const { env, patchFunctionsEnvCmd } = buildDossierLegEnv(leg, join(out, "env"));
  rmSync(join(out, "env"), { recursive: true, force: true });
  Object.assign(env, {
    TZ: "Europe/Zurich",
    WALKTHROUGH_OUT: out,
    WALKTHROUGH_SCRIPT: `${script}.walkthrough.ts`,
    WALKTHROUGH_STILLS: values.stills ? "1" : "",
  });
  if (values.keep) {
    env.WALKTHROUGH_CONTROL = out;
    for (const f of ["again", "stop"]) rmSync(join(out, f), { force: true });
  }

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
        `"cd web/apps/${app} && npx tsx ../../../scripts/walkthrough/session.ts"`,
    ],
    { cwd: root, stdio: "inherit", env },
  );
  process.exit(res.status ?? 1);
}

main();
