// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Plays a throwaway walkthrough script (ADR-0059) against the emulators and
 * records it. How to write the script and what to do with the result:
 * `.agents/skills/walkthrough/SKILL.md`.
 *
 * With `--before` it records that checkout as well, at the same time.
 * `--stills` takes only the pictures: for a change that isn't a flow, and
 * while writing the script. With `--keep` everything stays up for more takes:
 * `echo stills > .walkthrough/<script>/again` (or `video`), and
 * `touch .walkthrough/<script>/stop` at the end.
 *
 * Usage:
 *   npm run walkthrough -- --app checkout --script pay-online --before ../wt-before --stills --keep
 */

import { spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

async function main(): Promise<void> {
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

  const versions: { name: "after" | "before"; root: string }[] = [{ name: "after", root: ROOT }];
  if (values.before) {
    const root = resolve(values.before);
    if (!existsSync(join(root, "web/apps", app)) || realpathSync(root) === realpathSync(ROOT)) {
      console.error(`--before must be another checkout of this repository: ${root}`);
      process.exit(2);
    }
    for (const file of toolingFiles(app, script)) {
      cpSync(join(ROOT, file), join(root, file), { recursive: true });
    }
    versions.push({ name: "before", root });
  }

  const dir = join(ROOT, ".walkthrough", script);
  // All of the last recording, or its parts pass for the new one's.
  for (const old of ["after", "before", "verdict.json", "page", "again", "stop"]) {
    rmSync(join(dir, old), { recursive: true, force: true });
  }

  const results = await Promise.all(
    versions.map(async ({ name, root }) => {
      const out = join(dir, name);
      mkdirSync(out, { recursive: true });
      // The Storage emulator keeps its files in one fixed folder of the
      // temporary directory and deletes it when it stops, whoever else is
      // using it. Short, because sockets go there too.
      const tmp = mkdtempSync(join(tmpdir(), "wt-"));
      const env = {
        ...takeEnv(app, name, dir),
        TMPDIR: tmp,
        WALKTHROUGH_OUT: out,
        WALKTHROUGH_SCRIPT: `${script}.walkthrough.ts`,
        WALKTHROUGH_SOURCE: join(ROOT, source),
        WALKTHROUGH_STILLS: values.stills ? "1" : "",
        WALKTHROUGH_CONTROL: values.keep ? dir : "",
      };
      const command =
        // The recording shows what the functions really do, PDFs included,
        // and nothing else builds them. Builds @oww/shared first.
        "npm --prefix functions run build && " +
        `npx tsx scripts/port-block.ts -- bash -c '${env.PATCH_FUNCTIONS_ENV} && ` +
        'scripts/emulator-exec.sh --config "$FIREBASE_E2E_CONFIG" --only firestore,auth,functions,storage ' +
        `"cd web/apps/${app} && npx tsx ../../../scripts/walkthrough/session.ts"'`;
      try {
        return await play(name, command, root, env, out, values.keep);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }),
  );
  process.exit(results.every((code) => code === 0) ? 0 : 1);
}

/** The environment of the app's dossier leg, on ports of our own per version. */
function takeEnv(app: (typeof APPS)[number], version: "after" | "before", dir: string) {
  const leg = DOSSIER_LEGS.find((l) => l.app === app)!;
  const scratch = join(dir, `env-${version}`);
  const { env, patchFunctionsEnvCmd } = buildDossierLegEnv(leg, scratch);
  rmSync(scratch, { recursive: true, force: true });
  const [checkout, admin] = version === "after" ? ["5294", "5295"] : ["5296", "5297"];
  return {
    ...env,
    TZ: "Europe/Zurich",
    DOSSIER_CHECKOUT_PORT: checkout,
    DOSSIER_ADMIN_PORT: admin,
    PATCH_FUNCTIONS_ENV: patchFunctionsEnvCmd.replaceAll(":5288", `:${checkout}`).replaceAll(":5289", `:${admin}`),
  };
}

/**
 * Everything goes to a log; here appear the takes, and what went wrong. The
 * child writes to the file itself: through a pipe of ours, the emulators
 * would die of the closed pipe when we go, and not clean up.
 */
async function play(
  name: string,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  out: string,
  keep: boolean,
): Promise<number> {
  const logFile = join(out, "run.log");
  const log = openSync(logFile, "w");
  // A group of its own, so that a signal reaches everything in it, once.
  const child = spawn("bash", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  let stopped = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (stopped) return;
      stopped = true;
      try {
        process.kill(-child.pid!, "SIGINT");
      } catch {
        // Already gone.
      }
    });
  }

  let reported = 0;
  const report = () => {
    const takes = readFileSync(logFile, "utf8").split("\n").slice(0, -1).filter((l) => l.startsWith("TAKE-DONE"));
    for (const take of takes.slice(reported)) {
      console.log(`${name}: ${take}`);
      if (!take.includes("status=0")) console.log(readFileSync(join(out, "take.log"), "utf8").trimEnd());
    }
    reported = takes.length;
  };
  const watching = setInterval(report, 300);
  const code = await new Promise<number>((done) => {
    child.on("close", (c) => done(c ?? 1));
    child.on("error", () => done(1));
  });
  clearInterval(watching);
  report();
  const asked = stopped || (keep && existsSync(join(out, "..", "stop")));
  if (!asked && (reported === 0 || keep)) {
    console.error(`${name}: ended by itself (${code}), see ${logFile}`);
    console.error(readFileSync(logFile, "utf8").trimEnd().split("\n").slice(-15).join("\n"));
  }
  return code;
}

await main();
