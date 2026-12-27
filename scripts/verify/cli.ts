// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * CLI entry point for unified emulator & visual verification (`npm run verify -- …`).
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { VerifyDriverState } from "./daemon.ts";
import { renderWalkthroughPage } from "./render-html.ts";

const MAIN_ROOT = resolve(import.meta.dirname, "../..");
const ACTIVE_STATE_PATH = resolve(MAIN_ROOT, ".verify/active.json");
const DAEMONS_DIR = resolve(MAIN_ROOT, ".verify/daemons");
const DAEMON_PATH = resolve(import.meta.dirname, "daemon.ts");

const BOOLEAN_FLAGS = new Set([
  "kiosk",
  "mobile",
  "full",
  "scrolled",
  "video",
  "build",
  "skip-build",
  "no-mail",
  "terminal",
  "record",
  "own-device",
]);

const USAGE = `verify commands (ADR-0059)
  start --out <dir> [--ref <git-ref>] [--video]
  stop [--out <dir>]
  info [--out <dir>]

  open <session> [--app checkout|admin|mcp] [--kiosk] [--mobile]
  close <session>
  goto <session> <path> [--as label]
  look <session> [--as label] [--full]
  click <session> <target> [--timeout ms] [--as label]
  fill <session> <target> <value> [--timeout ms]
  press <session> <key> [--as label]
  hover <session> <target> [--as label]
  upload <session> <target> <filePath> [--as label]
  wait <session> <ms> [--as label]
  waitfor <session> <target> [--timeout ms] [--as label]
  step <session> "<caption>" [--prs 926,927]
  still <session> [name] [--scrolled]
  batch "<cmd1>" "<cmd2>" …   (or newline-separated commands on stdin)

  seam reset
  seam flags [flag=true|false ...] [--user <uid|member|admin>]
  seam sign-in <session> <member|admin|email>
  seam login-code <email|member|admin>
  seam tap <session> <badgeUid> <counter> [--own-device]
  seam terminal <session> approve|decline
  seam wallee-settle-terminal <visitId>
  seam wallee-online <session> enable|arrive|return [FULFILL|AUTHORIZED|FAILED]
  seam wallee-state <txId> <FULFILL|AUTHORIZED|FAILED>
  seam wallee-capture <txId>
  seam monthly-run [--backdate-visit <visitId>]
  seam seed <visit|active-membership|open-bills|admin-correction-bills|camt053> [flags]
  seam inspect <user|bills|checkout|membership|token|catalog|pricelists|machines> [arg]
  seam bill <billId> [--label "…"] [--session <session>] [--no-mail]

  journey start --id <ID>
  journey step <session> --title "…" --caption "…"
  journey save --id <ID> --title "…" --actor "…" --invariants <csv> --summary "…"

  page --dir <walkthroughDir> --title "…" [--intro "…"]`;

export function parseCliArgs(argv: string[]): {
  cmd: string | undefined;
  args: string[];
  flags: Record<string, string | boolean>;
} {
  const [cmd, ...rest] = argv;
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq > 2) {
        const rawVal = tok.slice(eq + 1);
        flags[tok.slice(2, eq)] =
          rawVal === "true" ? true : rawVal === "false" ? false : rawVal;
        continue;
      }
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      args.push(tok);
    }
  }
  return { cmd, args, flags };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function daemonRegistryFileFor(outDir: string): string {
  const sha = createHash("sha1").update(resolve(outDir)).digest("hex");
  return join(DAEMONS_DIR, `${sha}.json`);
}

function scanLiveDaemons(): VerifyDriverState[] {
  if (!existsSync(DAEMONS_DIR)) return [];
  const live: VerifyDriverState[] = [];
  for (const name of readdirSync(DAEMONS_DIR).sort()) {
    if (!name.endsWith(".json")) continue;
    const regPath = join(DAEMONS_DIR, name);
    try {
      const state = JSON.parse(readFileSync(regPath, "utf-8")) as VerifyDriverState;
      if (state && typeof state.pid === "number" && isPidAlive(state.pid)) {
        live.push(state);
      } else {
        rmSync(regPath, { force: true });
        if (state?.outDir) {
          const driverPath = join(state.outDir, "driver.json");
          if (existsSync(driverPath)) {
            try {
              const drv = JSON.parse(readFileSync(driverPath, "utf-8")) as VerifyDriverState;
              if (!isPidAlive(drv.pid)) rmSync(driverPath, { force: true });
            } catch {
              rmSync(driverPath, { force: true });
            }
          }
        }
      }
    } catch {
      rmSync(regPath, { force: true });
    }
  }
  return live;
}

export function loadDriverState(explicitOut?: string): VerifyDriverState | null {
  const envOut = process.env.VERIFY_OUT;
  const targetOut = explicitOut ?? envOut;
  if (targetOut) {
    const resolvedOut = resolve(targetOut);
    const statePath = join(resolvedOut, "driver.json");
    if (!existsSync(statePath)) return null;
    try {
      const state = JSON.parse(readFileSync(statePath, "utf-8")) as VerifyDriverState;
      if (isPidAlive(state.pid)) return state;
      rmSync(statePath, { force: true });
      rmSync(daemonRegistryFileFor(resolvedOut), { force: true });
      return null;
    } catch {
      return null;
    }
  }

  const live = scanLiveDaemons();
  if (live.length === 1) return live[0];
  if (live.length > 1) {
    const dirs = live.map((d) => d.outDir).join(", ");
    throw new Error(
      `Multiple verify daemons are running (${dirs}); pass --out <dir> or set VERIFY_OUT=<dir> to target one`,
    );
  }

  if (!existsSync(ACTIVE_STATE_PATH)) return null;
  try {
    const state = JSON.parse(readFileSync(ACTIVE_STATE_PATH, "utf-8")) as VerifyDriverState;
    if (isPidAlive(state.pid)) return state;
    rmSync(ACTIVE_STATE_PATH, { force: true });
    return null;
  } catch {
    return null;
  }
}

async function sendToDaemon(
  state: VerifyDriverState,
  cmd: string,
  args: string[],
  flags: Record<string, string | boolean>,
): Promise<{ ok: boolean; text: string }> {
  const res = await fetch(`http://127.0.0.1:${state.port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cmd, args, flags }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  return { ok: res.ok, text };
}

function forceKillProcessTree(supervisorPid?: number, pid?: number): void {
  for (const target of [
    supervisorPid ? -supervisorPid : 0,
    supervisorPid ?? 0,
    pid ? -pid : 0,
    pid ?? 0,
  ]) {
    if (!target) continue;
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Already exited or not a process group leader.
    }
  }
}

async function terminateProcessGroup(supervisorPid: number): Promise<void> {
  try {
    process.kill(-supervisorPid, "SIGTERM");
  } catch {
    try {
      process.kill(supervisorPid, "SIGTERM");
    } catch {
      return;
    }
  }
  const graceDeadline = Date.now() + 2_500;
  while (Date.now() < graceDeadline && isPidAlive(supervisorPid)) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (isPidAlive(supervisorPid)) {
    forceKillProcessTree(supervisorPid);
  }
}

async function startDaemon(flags: Record<string, string | boolean>): Promise<void> {
  const rawOut = typeof flags.out === "string" ? flags.out : process.env.VERIFY_OUT;
  if (!rawOut) {
    throw new Error("verify start requires --out <dir> (or VERIFY_OUT=<dir>)");
  }
  const outDir = resolve(rawOut);
  const existing = loadDriverState(outDir);
  if (existing) {
    console.log(`verify daemon already running for ${outDir}`);
    const info = await sendToDaemon(existing, "info", [], {});
    console.log(info.text);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  const logPath = join(outDir, "daemon.log");
  const logFd = openSync(logPath, "a");

  const daemonArgs = ["tsx", DAEMON_PATH, "--supervisor", "--out", outDir];
  if (typeof flags.ref === "string") daemonArgs.push("--ref", flags.ref);
  if (flags.video) daemonArgs.push("--video");
  if (flags.build) daemonArgs.push("--build");
  if (flags["skip-build"]) daemonArgs.push("--skip-build");

  let supervisorPid: number;
  try {
    const child = spawn("npx", daemonArgs, {
      cwd: MAIN_ROOT,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
    child.unref();
    supervisorPid = child.pid!;
  } finally {
    closeSync(logFd);
  }

  const deadline = Date.now() + 180_000;
  let ready: VerifyDriverState | null = null;
  while (Date.now() < deadline) {
    ready = loadDriverState(outDir);
    if (ready) break;
    if (!isPidAlive(supervisorPid)) {
      const logTail = existsSync(logPath)
        ? readFileSync(logPath, "utf-8").trimEnd().split("\n").slice(-45).join("\n")
        : "(no log output)";
      throw new Error(`verify daemon exited before becoming ready:\n${logTail}`);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!ready) {
    await terminateProcessGroup(supervisorPid);
    const logTail = existsSync(logPath)
      ? readFileSync(logPath, "utf-8").trimEnd().split("\n").slice(-45).join("\n")
      : "(no log output)";
    throw new Error(`verify daemon timed out starting (see ${logPath}):\n${logTail}`);
  }

  mkdirSync(dirname(ACTIVE_STATE_PATH), { recursive: true });
  writeFileSync(ACTIVE_STATE_PATH, JSON.stringify(ready, null, 2) + "\n");
  const info = await sendToDaemon(ready, "info", [], {});
  console.log(info.text);
}

async function stopDaemon(flags: Record<string, string | boolean>): Promise<void> {
  const explicitOut = typeof flags.out === "string" ? flags.out : undefined;
  const state = loadDriverState(explicitOut);
  if (!state) {
    console.log("verify daemon is not running");
    return;
  }

  try {
    const res = await sendToDaemon(state, "stop", [], {});
    console.log(res.text);
  } catch {
    // Connection may close as server exits; ensure process tree terminates.
    try {
      process.kill(state.pid, "SIGTERM");
    } catch {
      // Already exited.
    }
  }

  // Wait up to 20s for the supervisor + port-block + emulators (+ temp worktree
  // removal) to finish exiting so the port block is immediately reusable.
  const waitDeadline = Date.now() + 20_000;
  while (Date.now() < waitDeadline) {
    if (!isPidAlive(state.pid) && !isPidAlive(state.supervisorPid)) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  if (isPidAlive(state.pid) || isPidAlive(state.supervisorPid)) {
    forceKillProcessTree(state.supervisorPid, state.pid);
    rmSync(join(state.outDir, "driver.json"), { force: true });
    rmSync(daemonRegistryFileFor(state.outDir), { force: true });
  }
}

async function main(): Promise<void> {
  const { cmd, args, flags } = parseCliArgs(process.argv.slice(2));
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return;
  }

  if (cmd === "page") {
    const dirArg = typeof flags.dir === "string" ? flags.dir : args[0];
    const title = typeof flags.title === "string" ? flags.title : "";
    const intro = typeof flags.intro === "string" ? flags.intro : undefined;
    if (!dirArg || !title) {
      console.error('Usage: npm run verify -- page --dir <walkthroughDir> --title "…" [--intro "…"]');
      process.exit(2);
    }
    const outHtml = renderWalkthroughPage({
      dir: resolve(dirArg),
      title,
      intro,
    });
    console.log(outHtml);
    return;
  }

  if (cmd === "start") {
    await startDaemon(flags);
    return;
  }

  if (cmd === "stop") {
    await stopDaemon(flags);
    return;
  }

  const explicitOut = typeof flags.out === "string" ? flags.out : undefined;
  const forwardFlags = { ...flags };
  delete forwardFlags.out;

  if (cmd === "batch" && args.length === 0 && !process.stdin.isTTY) {
    for (const line of readFileSync(0, "utf-8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) args.push(trimmed);
    }
  }

  const state = loadDriverState(explicitOut);
  if (!state) {
    throw new Error(
      "verify daemon is not running — start it first with `npm run verify -- start --out <dir>`",
    );
  }
  const { ok, text } = await sendToDaemon(state, cmd, args, forwardFlags);
  console.log(text);
  if (!ok) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
