// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Isolated Emulator Verification Daemon (`npm run verify -- start ...`).
 *
 * Lifecycle stages:
 *   1. `--supervisor`: Acquires `.verify/main-root.lock` or creates a temporary
 *      detached `--ref <git-ref>` (or automatic `HEAD` for 2nd..5th concurrent
 *      daemons) worktree with isolated `node_modules` workspace links and zero
 *      mutation of `MAIN_ROOT`, ensures `functions/lib` is built, snapshots
 *      `functions/.env.local`, and runs `<targetRoot>/scripts/port-block.ts`.
 *   2. `--under-port-block`: Inside the acquired `PORT_BLOCK`, computes dynamic
 *      Vite ports from `PORT_OFFSET`, writes block-scoped test overrides to
 *      `<targetRoot>/functions/.env.local`, and boots `scripts/emulator-exec.sh`
 *      (`firestore`, `auth`, `functions`, `storage`).
 *   3. `--server`: Keeps `<targetRoot>/functions/.env.local` intact for the full
 *      daemon lifetime (Functions emulator spawns worker processes lazily on
 *      first invocation) and restores it only on shutdown/exit, seeds base
 *      emulator fixtures, lazily boots Vite dev servers (`--force`) on first
 *      `open --app <checkout|admin|mcp>`, registers in `.verify/daemons/`, and
 *      serves browser, recorder, seam, and journey commands over localhost HTTP.
 */

import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  BatchStepError,
  createBrowserCore,
  parseStepTokens,
  tokenizeStep,
} from "./browser-core.ts";
import { recordUiStep } from "./deliverables.ts";
import { handleSeamCommand, seedVerificationEmulators } from "./seams.ts";
import type {
  DossierBillArtifact,
  DossierJourneyRecord,
  DossierUiStep,
} from "./types.ts";

const MAIN_ROOT = resolve(import.meta.dirname, "../..");
const ACTIVE_STATE_PATH = resolve(MAIN_ROOT, ".verify/active.json");
const DAEMONS_DIR = resolve(MAIN_ROOT, ".verify/daemons");
const MAIN_ROOT_LOCK_PATH = resolve(MAIN_ROOT, ".verify/main-root.lock");
const APPS = ["checkout", "admin", "mcp"] as const;
const SKIP_NM_ENTRIES = new Set([".vite", ".vite-temp", ".cache", ".tmp"]);
type AppName = (typeof APPS)[number];

export interface VerifyDriverState {
  port: number;
  pid: number;
  supervisorPid: number;
  outDir: string;
  worktreeRoot: string;
  tempWorktree: string | null;
  portBlock: string;
  portOffset: number;
  appUrls: Record<AppName, string>;
  video: boolean;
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

function pruneDeadDaemonRegistryEntries(): void {
  if (!existsSync(DAEMONS_DIR)) return;
  for (const name of readdirSync(DAEMONS_DIR)) {
    if (!name.endsWith(".json")) continue;
    const regPath = join(DAEMONS_DIR, name);
    try {
      const state = JSON.parse(readFileSync(regPath, "utf-8")) as VerifyDriverState;
      if (!state || typeof state.pid !== "number" || !isPidAlive(state.pid)) {
        rmSync(regPath, { force: true });
      }
    } catch {
      rmSync(regPath, { force: true });
    }
  }
}

function tryAcquireMainRootLock(supervisorPid: number, outDir: string): (() => void) | null {
  mkdirSync(dirname(MAIN_ROOT_LOCK_PATH), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(MAIN_ROOT_LOCK_PATH, "wx");
      try {
        writeFileSync(
          fd,
          JSON.stringify(
            {
              supervisorPid,
              outDir,
              acquiredAt: new Date().toISOString(),
            },
            null,
            2,
          ) + "\n",
        );
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (!existsSync(MAIN_ROOT_LOCK_PATH)) return;
          const cur = JSON.parse(readFileSync(MAIN_ROOT_LOCK_PATH, "utf-8")) as {
            supervisorPid?: number;
          };
          if (cur.supervisorPid === supervisorPid) {
            rmSync(MAIN_ROOT_LOCK_PATH, { force: true });
          }
        } catch {
          // Ignore best-effort lock cleanup error.
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      try {
        const existing = JSON.parse(readFileSync(MAIN_ROOT_LOCK_PATH, "utf-8")) as {
          supervisorPid?: number;
        };
        if (
          typeof existing.supervisorPid === "number" &&
          existing.supervisorPid !== supervisorPid &&
          isPidAlive(existing.supervisorPid)
        ) {
          return null;
        }
      } catch {
        // Corrupt or unreadable lock file; remove and retry atomic wx.
      }
      rmSync(MAIN_ROOT_LOCK_PATH, { force: true });
    }
  }
  return null;
}

function parseDaemonFlags(argv: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  const bools = new Set([
    "supervisor",
    "under-port-block",
    "server",
    "video",
    "build",
    "skip-build",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) continue;
    const key = tok.slice(2);
    if (bools.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function patchEnvText(baseText: string, overrides: Record<string, string>): string {
  const lines = baseText.split(/\r?\n/);
  const seen = new Set<string>();
  const updated = lines.map((line) => {
    const eq = line.indexOf("=");
    if (eq <= 0 || line.trimStart().startsWith("#")) return line;
    const key = line.slice(0, eq).trim();
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      seen.add(key);
      return `${key}=${overrides[key]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(overrides)) {
    if (!seen.has(k)) updated.push(`${k}=${v}`);
  }
  return updated.join("\n").replace(/\n+$/, "") + "\n";
}

function assertCleanWorkingTreeForConcurrentDaemon(outDir: string): void {
  const rawDirty = execFileSync(
    "git",
    ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules"],
    { cwd: MAIN_ROOT, encoding: "utf-8" },
  ).trim();
  if (!rawDirty) return;

  const resolvedOut = resolve(outDir);
  const dirtyLines = rawDirty
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => {
      if (!line) return false;
      const rawPath = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
      const candidatePath = rawPath.includes(" -> ")
        ? rawPath.split(" -> ").pop()!.trim()
        : rawPath;
      const absCandidate = resolve(MAIN_ROOT, candidatePath);
      // Ignore the new daemon's own `outDir` (e.g. `outDir/daemon.log` when `--out`
      // points to a custom folder inside the checkout).
      if (
        absCandidate === resolvedOut ||
        absCandidate.startsWith(resolvedOut + sep) ||
        resolvedOut.startsWith(absCandidate + sep)
      ) {
        return false;
      }
      return true;
    });
  if (dirtyLines.length === 0) return;

  throw new Error(
    "Cannot start a second concurrent verify daemon without --ref while the working tree has uncommitted changes " +
      "(a detached HEAD worktree would miss your uncommitted edits):\n" +
      `${dirtyLines.join("\n")}\n` +
      "Stop the running verify daemon (`npm run verify -- stop --out <dir>`), commit or stash your changes first, or pass `--ref HEAD` explicitly.",
  );
}

function bootstrapTempWorktree(
  ref: string,
  opts: { scratchTmpDir?: string } = {},
): string {
  const wtDir = mkdtempSync(join(tmpdir(), "oww-verify-wt-"));
  try {
    execFileSync("git", ["worktree", "add", "--detach", wtDir, ref], {
      cwd: MAIN_ROOT,
      stdio: "inherit",
    });
  } catch (err) {
    rmSync(wtDir, { recursive: true, force: true });
    throw err;
  }

  try {
    // Create an isolated `node_modules` directory in `wtDir`: symlink third-party
    // packages from `MAIN_ROOT/node_modules`, keep `.vite` / `.vite-temp` / `.cache` /
    // `.tmp` unsymlinked so Vite pre-bundles stay local to `wtDir`, and point
    // `@oww/*` to `wtDir`'s own packages!
    const mainNm = join(MAIN_ROOT, "node_modules");
    const wtNm = join(wtDir, "node_modules");
    mkdirSync(wtNm, { recursive: true });
    for (const entry of readdirSync(mainNm)) {
      if (entry === "@oww" || SKIP_NM_ENTRIES.has(entry)) continue;
      symlinkSync(join(mainNm, entry), join(wtNm, entry));
    }
    const wtOww = join(wtNm, "@oww");
    mkdirSync(wtOww, { recursive: true });
    const workspaceLinks: Array<[string, string]> = [
      ["shared", "shared"],
      ["modules", "web/modules"],
      ["checkout", "web/apps/checkout"],
      ["admin", "web/apps/admin"],
      ["mcp", "web/apps/mcp"],
    ];
    for (const [pkgName, relTarget] of workspaceLinks) {
      const targetPath = join(wtDir, relTarget);
      if (existsSync(targetPath)) {
        symlinkSync(targetPath, join(wtOww, pkgName));
      }
    }

    for (const subRel of [
      "functions/node_modules",
      "web/apps/checkout/node_modules",
      "web/apps/admin/node_modules",
      "web/apps/mcp/node_modules",
    ]) {
      const mainSubNm = join(MAIN_ROOT, subRel);
      const wtSubNm = join(wtDir, subRel);
      if (!existsSync(mainSubNm) || !existsSync(dirname(wtSubNm))) continue;
      mkdirSync(wtSubNm, { recursive: true });
      for (const entry of readdirSync(mainSubNm)) {
        if (entry === "@oww" || SKIP_NM_ENTRIES.has(entry)) continue;
        symlinkSync(join(mainSubNm, entry), join(wtSubNm, entry));
      }
    }

    // Ensure `<wtDir>/scripts/port-block.ts` and its local script/config inputs
    // in `wtDir` ALWAYS match `MAIN_ROOT` (even on older `--ref`s whose own
    // `port-block.ts` lacked pinned Eventarc/Tasks/Firestore-websocket ports)
    // and ALWAYS resolve `projectRoot = wtDir` without mutating `MAIN_ROOT`.
    const mainScriptsDir = join(MAIN_ROOT, "scripts");
    const wtScriptsDir = join(wtDir, "scripts");
    mkdirSync(wtScriptsDir, { recursive: true });
    for (const scriptEntry of readdirSync(mainScriptsDir)) {
      const alwaysSyncFromMain =
        (scriptEntry.startsWith("port-block") &&
          !scriptEntry.endsWith(".test.ts") &&
          (scriptEntry.endsWith(".ts") || scriptEntry.endsWith(".json"))) ||
        scriptEntry === "ops-dir.ts" ||
        scriptEntry === "emulator-exec.sh";
      const fallbackIfMissing = scriptEntry === "generate-env.ts";
      if (!alwaysSyncFromMain && !fallbackIfMissing) continue;
      const dst = join(wtScriptsDir, scriptEntry);
      if (alwaysSyncFromMain || !existsSync(dst)) {
        cpSync(join(mainScriptsDir, scriptEntry), dst, { force: true });
      }
    }
    for (const rootFile of [
      "firebase.e2e.json",
      "firebase.json",
      "functions/.env.test",
      "web/apps/checkout/.env.test",
      "web/apps/admin/.env.test",
      "web/apps/mcp/.env.test",
    ]) {
      const src = join(MAIN_ROOT, rootFile);
      const dst = join(wtDir, rootFile);
      if (!existsSync(dst) && existsSync(src) && existsSync(dirname(dst))) {
        cpSync(src, dst);
      }
    }

    // Materialize `.env.development` and `functions/.env.local` in `wtDir`.
    for (const app of APPS) {
      const dst = join(wtDir, "web/apps", app, ".env.development");
      if (existsSync(dst) || !existsSync(dirname(dst))) continue;
      const mainDev = join(MAIN_ROOT, "web/apps", app, ".env.development");
      const wtTest = join(wtDir, "web/apps", app, ".env.test");
      const mainTest = join(MAIN_ROOT, "web/apps", app, ".env.test");
      const src = [mainDev, wtTest, mainTest].find(existsSync);
      if (src) copyFileSync(src, dst);
    }
    const wtFuncEnv = join(wtDir, "functions/.env.local");
    if (!existsSync(wtFuncEnv)) {
      const src = [
        join(wtDir, "functions/.env.test"),
        join(MAIN_ROOT, "functions/.env.test"),
      ].find(existsSync);
      if (src) copyFileSync(src, wtFuncEnv);
    }

    // Always build `@oww/shared`, protos, and `functions` inside `wtDir` itself
    // so temporary worktrees never copy potentially mismatched `shared/dist` or
    // `functions/lib` artifacts from `MAIN_ROOT`.
    console.log(`[verify] Building @oww/shared + functions in temporary worktree (${ref})...`);
    const buildRes = spawnSync("npm", ["--prefix", "functions", "run", "build"], {
      cwd: wtDir,
      stdio: "inherit",
      env: opts.scratchTmpDir
        ? { ...process.env, TMPDIR: opts.scratchTmpDir }
        : process.env,
    });
    if (buildRes.status !== 0) {
      throw new Error(`Failed building functions in temporary worktree (${ref})`);
    }

    return wtDir;
  } catch (err) {
    try {
      execFileSync("git", ["worktree", "remove", "--force", wtDir], {
        cwd: MAIN_ROOT,
        stdio: "ignore",
      });
    } catch {
      // Fall through to rmSync.
    }
    rmSync(wtDir, { recursive: true, force: true });
    throw err;
  }
}

function createEnvLocalRestorer(targetRoot: string, backupDir: string): () => void {
  const envLocalPath = join(targetRoot, "functions/.env.local");
  const bakFile = join(backupDir, "functions.env.local.bak");
  const absentFile = join(backupDir, "functions.env.local.absent");
  if (!existsSync(bakFile) && !existsSync(absentFile)) {
    if (existsSync(envLocalPath)) {
      writeFileSync(bakFile, readFileSync(envLocalPath));
    } else {
      writeFileSync(absentFile, "1");
    }
  }
  return () => {
    try {
      if (existsSync(bakFile)) {
        writeFileSync(envLocalPath, readFileSync(bakFile));
      } else if (existsSync(absentFile) && existsSync(envLocalPath)) {
        unlinkSync(envLocalPath);
      }
    } catch {
      // Ignore best-effort cleanup failure.
    }
  };
}

function restoreEnvLocalFromBackupDir(targetRoot: string, backupDir: string): void {
  const envLocalPath = join(targetRoot, "functions/.env.local");
  const bakFile = join(backupDir, "functions.env.local.bak");
  const absentFile = join(backupDir, "functions.env.local.absent");
  try {
    if (existsSync(bakFile)) {
      writeFileSync(envLocalPath, readFileSync(bakFile));
    } else if (existsSync(absentFile) && existsSync(envLocalPath)) {
      unlinkSync(envLocalPath);
    }
  } catch {
    // Ignore best-effort cleanup failure.
  }
}

async function runSupervisor(flags: Record<string, string | boolean>): Promise<void> {
  const outDir = resolve(String(flags.out));
  mkdirSync(outDir, { recursive: true });
  const ref = typeof flags.ref === "string" ? flags.ref : null;
  const video = Boolean(flags.video);
  const skipBuild = Boolean(flags["skip-build"]);

  // Short prefix (`vt-`) keeps `TMPDIR` well under the 108-byte Unix domain
  // socket limit while giving each daemon's Storage emulator and Playwright
  // instance a private temp folder that cannot clobber concurrent runs.
  const scratchDir = mkdtempSync(join(tmpdir(), "vt-"));
  let tempWorktree: string | null = null;
  let targetRoot = MAIN_ROOT;
  let releaseMainRootLock: (() => void) | null = null;

  const cleanupWorktree = () => {
    try {
      releaseMainRootLock?.();
      releaseMainRootLock = null;
    } catch {
      // Ignore.
    }
    try {
      rmSync(daemonRegistryFileFor(outDir), { force: true });
    } catch {
      // Ignore.
    }
    if (tempWorktree) {
      const wt = tempWorktree;
      tempWorktree = null;
      try {
        execFileSync("git", ["worktree", "remove", "--force", wt], {
          cwd: MAIN_ROOT,
          stdio: "ignore",
        });
      } catch {
        // Fall through to rmSync + prune below.
      }
      try {
        rmSync(wt, { recursive: true, force: true });
      } catch {
        // Ignore.
      }
      try {
        execFileSync("git", ["worktree", "prune"], {
          cwd: MAIN_ROOT,
          stdio: "ignore",
        });
      } catch {
        // Ignore.
      }
    }
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  };

  process.on("exit", cleanupWorktree);

  try {
    if (ref) {
      console.log(`[verify] Creating temporary detached worktree for ${ref}...`);
      tempWorktree = bootstrapTempWorktree(ref, { scratchTmpDir: scratchDir });
      targetRoot = tempWorktree;
    } else {
      releaseMainRootLock = tryAcquireMainRootLock(process.pid, outDir);
      if (!releaseMainRootLock) {
        assertCleanWorkingTreeForConcurrentDaemon(outDir);
        console.log(
          "[verify] Main working tree is held by another live verify daemon; creating isolated HEAD worktree...",
        );
        tempWorktree = bootstrapTempWorktree("HEAD", { scratchTmpDir: scratchDir });
        targetRoot = tempWorktree;
      } else {
        // Ensure `.env.development` exists for Vite if running in an uninitialized CI checkout.
        for (const app of APPS) {
          const devEnv = join(targetRoot, "web/apps", app, ".env.development");
          const testEnv = join(targetRoot, "web/apps", app, ".env.test");
          if (!existsSync(devEnv) && existsSync(testEnv)) {
            copyFileSync(testEnv, devEnv);
          }
        }
        // Always rebuild `@oww/shared`, protos, and `functions` on `verify start`
        // so edits to PDF builders, callables, or shared contracts are never stale.
        if (!skipBuild) {
          console.log("[verify] Building @oww/shared + functions...");
          const res = spawnSync("npm", ["--prefix", "functions", "run", "build"], {
            cwd: targetRoot,
            stdio: "inherit",
            env: { ...process.env, TMPDIR: scratchDir },
          });
          if (res.status !== 0) {
            throw new Error(`functions build failed with exit code ${res.status}`);
          }
        }
      }
    }

    // Snapshot `functions/.env.local` BEFORE `port-block.ts` runs so we restore
    // exact pre-run bytes when `port-block.ts` exits.
    const restoreOriginalEnv = createEnvLocalRestorer(targetRoot, scratchDir);
    process.on("exit", restoreOriginalEnv);

    // Always run `<targetRoot>/scripts/port-block.ts` so `projectRoot` inside
    // `port-block.ts` resolves to `targetRoot` and never mutates `MAIN_ROOT`
    // when running in a temporary worktree.
    const portBlockScript = join(targetRoot, "scripts/port-block.ts");
    const daemonScript = join(MAIN_ROOT, "scripts/verify/daemon.ts");
    const childArgs = [
      "tsx",
      portBlockScript,
      "--",
      "npx",
      "tsx",
      daemonScript,
      "--under-port-block",
      "--out",
      outDir,
      "--target-root",
      targetRoot,
      "--scratch",
      scratchDir,
      "--supervisor-pid",
      String(process.pid),
      ...(tempWorktree ? ["--temp-worktree", tempWorktree] : []),
      ...(video ? ["--video"] : []),
    ];

    const childEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: scratchDir };
    // Never inherit an outer PORT_BLOCK unless explicitly requested; each verify
    // daemon wants its own dedicated block.
    delete childEnv.PORT_BLOCK;
    delete childEnv.PORT_OFFSET;
    // For historical `--ref` worktrees, use checked-in `.env.test` fixtures in
    // `port-block.ts` rather than running `generate-env.ts` against a newer
    // sibling `machine-auth-operations/config.jsonc`.
    if (tempWorktree && ref && ref !== "HEAD") {
      childEnv.OPERATIONS_CONFIG_DIR = join(scratchDir, "isolated-ops-config");
    }

    const child = spawn("npx", childArgs, {
      cwd: targetRoot,
      stdio: "inherit",
      env: childEnv,
    });

    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(sig, () => {
        if (!child.killed) child.kill(sig);
      });
    }

    const exitCode = await new Promise<number>((done) => {
      child.on("close", (code) => done(code ?? 0));
      child.on("error", () => done(1));
    });
    restoreOriginalEnv();
    cleanupWorktree();
    process.exit(exitCode);
  } finally {
    cleanupWorktree();
  }
}

async function runUnderPortBlock(flags: Record<string, string | boolean>): Promise<void> {
  const outDir = resolve(String(flags.out));
  const targetRoot = resolve(String(flags["target-root"] ?? MAIN_ROOT));
  const scratchDir = resolve(String(flags.scratch));
  const supervisorPid = String(flags["supervisor-pid"] ?? process.pid);
  const tempWorktree =
    typeof flags["temp-worktree"] === "string" ? flags["temp-worktree"] : "";
  const video = Boolean(flags.video);

  const offset = Number(process.env.PORT_OFFSET ?? "10000");
  const blockIdx = Math.max(1, Math.round(offset / 10000));
  const checkoutPort = 5280 + blockIdx * 10 + 1;
  const adminPort = 5280 + blockIdx * 10 + 2;
  const mcpPort = 5280 + blockIdx * 10 + 3;

  const runtimeCfgName = process.env.FIREBASE_E2E_CONFIG ?? "firebase.e2e.json";
  if (
    targetRoot !== MAIN_ROOT &&
    !existsSync(join(targetRoot, runtimeCfgName)) &&
    existsSync(join(MAIN_ROOT, runtimeCfgName))
  ) {
    cpSync(join(MAIN_ROOT, runtimeCfgName), join(targetRoot, runtimeCfgName));
  }
  if (
    targetRoot !== MAIN_ROOT &&
    !existsSync(join(targetRoot, "functions/.secret.local")) &&
    existsSync(join(MAIN_ROOT, "functions/.secret.local"))
  ) {
    cpSync(
      join(MAIN_ROOT, "functions/.secret.local"),
      join(targetRoot, "functions/.secret.local"),
    );
  }

  // Ensure pre-boot backup exists, then write clean test + block-port overrides.
  // Keep `functions/.env.local` on disk until shutdown/exit because the Firebase
  // Functions emulator spawns worker processes lazily on first invocation!
  createEnvLocalRestorer(targetRoot, scratchDir);
  const restoreEnv = () => restoreEnvLocalFromBackupDir(targetRoot, scratchDir);
  process.on("exit", restoreEnv);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      restoreEnv();
    });
  }

  const baseTestEnvPath = existsSync(join(targetRoot, "functions/.env.test"))
    ? join(targetRoot, "functions/.env.test")
    : join(MAIN_ROOT, "functions/.env.test");
  const baseEnvText = readFileSync(baseTestEnvPath, "utf-8");
  const patchedEnv = patchEnvText(baseEnvText, {
    LOGIN_ALLOWED_ORIGINS: `https://localhost:${checkoutPort},https://localhost:${adminPort},http://localhost:${mcpPort}`,
    CHECKOUT_DOMAIN: `localhost:${checkoutPort}`,
    MCP_ORIGIN: `http://localhost:${mcpPort}`,
    PAYMENT_IBAN: "CH93 0076 2011 6238 5295 7",
    PAYMENT_RECIPIENT_NAME: "Offene Werkstatt Wädenswil",
    PAYMENT_RECIPIENT_STREET: "Seestrasse 109",
    PAYMENT_RECIPIENT_POSTAL_CODE: "8820",
    PAYMENT_RECIPIENT_CITY: "Wädenswil",
    PAYMENT_RECIPIENT_COUNTRY: "CH",
    PAYMENT_CURRENCY: "CHF",
    PAYMENT_METHODS_KIOSK: "wallee_terminal,rechnung,monthly",
    PAYMENT_METHODS_WEB: "rechnung,monthly,wallee_web",
    WALLEE_SPACE_ID: "100",
    WALLEE_USER_ID: "200",
    WALLEE_TERMINAL_ID: "300",
    WALLEE_REFERENCE_PREFIX: "P",
  });
  writeFileSync(join(targetRoot, "functions/.env.local"), patchedEnv);

  const emulatorExecScript = existsSync(join(targetRoot, "scripts/emulator-exec.sh"))
    ? join(targetRoot, "scripts/emulator-exec.sh")
    : join(MAIN_ROOT, "scripts/emulator-exec.sh");
  const daemonScript = join(MAIN_ROOT, "scripts/verify/daemon.ts");

  const serverCmd = [
    "npx",
    "tsx",
    JSON.stringify(daemonScript),
    "--server",
    "--out",
    JSON.stringify(outDir),
    "--target-root",
    JSON.stringify(targetRoot),
    "--scratch",
    JSON.stringify(scratchDir),
    "--supervisor-pid",
    JSON.stringify(supervisorPid),
    "--checkout-port",
    String(checkoutPort),
    "--admin-port",
    String(adminPort),
    "--mcp-port",
    String(mcpPort),
    ...(tempWorktree ? ["--temp-worktree", JSON.stringify(tempWorktree)] : []),
    ...(video ? ["--video"] : []),
  ].join(" ");

  const child = spawn(
    emulatorExecScript,
    [
      "--config",
      runtimeCfgName,
      "--only",
      "firestore,auth,functions,storage",
      serverCmd,
    ],
    {
      cwd: targetRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        TZ: "Europe/Zurich",
        FUNCTIONS_EMULATOR: "true",
        GCLOUD_PROJECT: "oww-maco",
      },
    },
  );

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }

  const exitCode = await new Promise<number>((done) => {
    child.on("close", (code) => done(code ?? 0));
    child.on("error", () => done(1));
  });
  restoreEnv();
  process.exit(exitCode);
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const sock = connect({ port, host: "localhost" });
    sock.setTimeout(800);
    const finish = (ok: boolean) => {
      sock.destroy();
      done(ok);
    };
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
    sock.on("timeout", () => finish(false));
  });
}

async function killStalePortListener(port: number): Promise<void> {
  if (!(await isPortListening(port))) return;
  const listPids = (): number[] => {
    const res = spawnSync("lsof", ["-ti", `:${port}`], { encoding: "utf-8" });
    if (!res.stdout) return [];
    return res.stdout
      .split(/\s+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0 && n !== process.pid);
  };

  const pids = listPids();
  if (pids.length === 0) return;

  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Ignore.
    }
  }
  const termDeadline = Date.now() + 1_500;
  while (Date.now() < termDeadline && (await isPortListening(port))) {
    await new Promise((r) => setTimeout(r, 150));
  }
  if (await isPortListening(port)) {
    for (const pid of listPids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore.
      }
    }
    const killDeadline = Date.now() + 1_000;
    while (Date.now() < killDeadline && (await isPortListening(port))) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

function resolveAppName(raw?: string | boolean): AppName {
  if (raw === "admin" || raw === "mcp" || raw === "checkout") return raw;
  return "checkout";
}

async function runServer(flags: Record<string, string | boolean>): Promise<void> {
  const outDir = resolve(String(flags.out));
  const targetRoot = resolve(String(flags["target-root"] ?? MAIN_ROOT));
  const scratchDir = resolve(String(flags.scratch));
  const supervisorPid = Number(flags["supervisor-pid"] ?? process.pid);
  const tempWorktree =
    typeof flags["temp-worktree"] === "string" ? flags["temp-worktree"] : null;
  const video = Boolean(flags.video);
  const checkoutPort = Number(flags["checkout-port"]);
  const adminPort = Number(flags["admin-port"]);
  const mcpPort = Number(flags["mcp-port"]);
  const registryPath = daemonRegistryFileFor(outDir);

  // IMPORTANT: Do NOT restore `functions/.env.local` here! The Firebase
  // Functions emulator spawns worker processes lazily on FIRST function
  // invocation and reads `functions/.env.local` from disk at that moment.
  // We keep the patched `.env.local` in place for the lifetime of the daemon
  // and restore it only on shutdown / process exit.

  // Set in-process env vars for direct Functions library calls (`runMonthlyBillRun`,
  // `settleTransaction`, `tryGeneratePdf`, `collectBillDeliverable`).
  const fsPort = process.env.EMULATOR_FIRESTORE_PORT ?? "8180";
  const authPort = process.env.EMULATOR_AUTH_PORT ?? "9199";
  const fnPort = process.env.EMULATOR_FUNCTIONS_PORT ?? "5101";
  const storagePort = process.env.EMULATOR_STORAGE_PORT ?? "9299";

  process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${fsPort}`;
  process.env.FIREBASE_AUTH_EMULATOR_HOST = `127.0.0.1:${authPort}`;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${storagePort}`;
  process.env.FUNCTIONS_EMULATOR = "true";
  process.env.GCLOUD_PROJECT = "oww-maco";
  process.env.FIREBASE_CONFIG = JSON.stringify({
    projectId: "oww-maco",
    storageBucket: "oww-maco.firebasestorage.app",
  });
  process.env.PAYMENT_IBAN = "CH93 0076 2011 6238 5295 7";
  process.env.PAYMENT_RECIPIENT_NAME = "Offene Werkstatt Wädenswil";
  process.env.PAYMENT_RECIPIENT_STREET = "Seestrasse 109";
  process.env.PAYMENT_RECIPIENT_POSTAL_CODE = "8820";
  process.env.PAYMENT_RECIPIENT_CITY = "Wädenswil";
  process.env.PAYMENT_RECIPIENT_COUNTRY = "CH";
  process.env.PAYMENT_CURRENCY = "CHF";
  process.env.WALLEE_SPACE_ID = "100";
  process.env.WALLEE_USER_ID = "200";
  process.env.WALLEE_TERMINAL_ID = "300";
  process.env.WALLEE_REFERENCE_PREFIX = "P";

  mkdirSync(join(outDir, "assets"), { recursive: true });

  console.log("[verify] Seeding base Firestore & Auth verification fixtures...");
  await seedVerificationEmulators();

  const appPorts: Record<AppName, number> = {
    checkout: checkoutPort,
    admin: adminPort,
    mcp: mcpPort,
  };
  const appUrls: Record<AppName, string> = {
    checkout: `https://localhost:${checkoutPort}`,
    admin: `https://localhost:${adminPort}`,
    mcp: `http://localhost:${mcpPort}`,
  };

  // Lazy Vite dev server manager with full stderr capture on crash.
  const viteProcesses = new Map<AppName, ChildProcess>();
  const vitePending = new Map<AppName, Promise<void>>();

  const stopAllVite = () => {
    for (const proc of viteProcesses.values()) {
      try {
        if (proc.pid) process.kill(-proc.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    viteProcesses.clear();
  };

  const stopAllViteAsync = async () => {
    const procs = [...viteProcesses.values()];
    viteProcesses.clear();
    for (const proc of procs) {
      try {
        if (proc.pid) process.kill(-proc.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    const termDeadline = Date.now() + 2_000;
    while (
      Date.now() < termDeadline &&
      procs.some((p) => p.exitCode === null && p.pid !== undefined && isPidAlive(p.pid))
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const proc of procs) {
      if (proc.exitCode === null && proc.pid !== undefined && isPidAlive(proc.pid)) {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          // Ignore.
        }
      }
    }
  };

  process.on("exit", () => {
    stopAllVite();
    rmSync(join(outDir, "driver.json"), { force: true });
    rmSync(registryPath, { force: true });
    restoreEnvLocalFromBackupDir(targetRoot, scratchDir);
  });

  const ensureViteServer = async (app: AppName): Promise<void> => {
    if (viteProcesses.has(app)) {
      const existing = viteProcesses.get(app)!;
      if (existing.exitCode === null) return;
      viteProcesses.delete(app);
    }
    if (vitePending.has(app)) {
      await vitePending.get(app);
      return;
    }

    const startPromise = (async () => {
      const port = appPorts[app];
      await killStalePortListener(port);
      if (await isPortListening(port)) {
        throw new Error(
          `Vite port ${port} for ${app} is already in use before daemon started it`,
        );
      }
      const appDir = join(targetRoot, "web/apps", app);
      const outputChunks: string[] = [];
      const proc = spawn(
        "npx",
        ["vite", "--force", "--port", String(port), "--strictPort"],
        {
          cwd: appDir,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            BROWSER: "none",
            VITE_EMULATOR_AUTH_PORT: String(authPort),
            VITE_EMULATOR_FIRESTORE_PORT: String(fsPort),
            VITE_EMULATOR_FUNCTIONS_PORT: String(fnPort),
            VITE_EMULATOR_STORAGE_PORT: String(storagePort),
            VITE_SMS_LOGIN_ENABLED: "true",
            VITE_CHECKOUT_DOMAIN: `localhost:${checkoutPort}`,
            VITE_ADMIN_DOMAIN: `localhost:${adminPort}`,
            VITE_PAYMENT_METHODS_KIOSK: "wallee_terminal,rechnung,monthly",
            VITE_PAYMENT_METHODS_WEB: "rechnung,monthly,wallee_web",
          },
        },
      );
      proc.stdout?.on("data", (buf: Buffer) => outputChunks.push(buf.toString("utf-8")));
      proc.stderr?.on("data", (buf: Buffer) => outputChunks.push(buf.toString("utf-8")));
      // Track `proc` immediately so `stopAllViteAsync()` terminates it even if
      // `verify stop` arrives while Vite is still booting.
      viteProcesses.set(app, proc);

      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null) {
          viteProcesses.delete(app);
          throw new Error(
            `Vite dev server for "${app}" crashed on port ${port} (exit ${proc.exitCode}):\n${outputChunks.join("")}`,
          );
        }
        if (await isPortListening(port)) {
          return;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      viteProcesses.delete(app);
      try {
        if (proc.pid) process.kill(-proc.pid, "SIGTERM");
      } catch {
        // Ignore.
      }
      throw new Error(
        `Vite dev server for "${app}" did not start listening on port ${port} within 60s:\n${outputChunks.join("")}`,
      );
    })();

    vitePending.set(app, startPromise);
    try {
      await startPromise;
    } finally {
      vitePending.delete(app);
    }
  };

  // Active domain journey tracking (`verify journey start|step|save`).
  let activeJourney: {
    id: string;
    steps: DossierUiStep[];
    deliverables: DossierBillArtifact[];
  } | null = null;
  let lastStepCaption = "";
  let stillsInCurrentStep = 0;

  const listStillsOnDisk = (): string[] => {
    const stillsDir = join(outDir, "stills");
    if (!existsSync(stillsDir)) return [];
    return readdirSync(stillsDir)
      .filter((f) => f.endsWith(".png"))
      .sort();
  };
  const consumedStills = new Set<string>();

  const handleJourneyCommand = async (
    args: string[],
    jFlags: Record<string, string | boolean>,
  ): Promise<string> => {
    const [sub, ...rest] = args;
    if (sub === "start") {
      const id = String(jFlags.id ?? rest[0] ?? "").trim();
      if (!id) throw new Error("journey start --id <ID>");
      for (const f of listStillsOnDisk()) consumedStills.add(f);
      lastStepCaption = "";
      stillsInCurrentStep = 0;
      activeJourney = { id, steps: [], deliverables: [] };
      return `started journey ${id}`;
    }

    if (sub === "step") {
      const sessionName = rest[0] ?? (typeof jFlags.session === "string" ? jFlags.session : "");
      if (!sessionName) {
        throw new Error('journey step <session> --title "…" --caption "…"');
      }
      if (!activeJourney) {
        const autoId = typeof jFlags.id === "string" ? jFlags.id : "JOURNEY";
        activeJourney = { id: autoId, steps: [], deliverables: [] };
      }
      const title = String(jFlags.title ?? lastStepCaption ?? `Step ${activeJourney.steps.length + 1}`);
      const caption = String(jFlags.caption ?? title);
      const s = core.session(sessionName);
      const entry = await recordUiStep(
        s.page,
        activeJourney.id,
        activeJourney.steps,
        title,
        caption,
        outDir,
      );
      return `recorded journey step ${entry.index}: ${join(outDir, entry.imageFile)}`;
    }

    if (sub === "save") {
      const id = String(jFlags.id ?? activeJourney?.id ?? "").trim();
      const title = String(jFlags.title ?? id).trim();
      const actorAndChannel = String(jFlags.actor ?? "").trim();
      const invariantsRaw = typeof jFlags.invariants === "string" ? jFlags.invariants : "";
      const invariantsCovered = invariantsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const summary = String(jFlags.summary ?? "").trim();
      if (!id) {
        throw new Error(
          'journey save --id <ID> --title "…" --actor "…" --invariants <csv> --summary "…"',
        );
      }

      const steps: DossierUiStep[] = activeJourney?.id === id ? [...activeJourney.steps] : [];
      const deliverables: DossierBillArtifact[] =
        activeJourney?.id === id ? [...activeJourney.deliverables] : [];

      if (steps.length === 0) {
        for (const stillFile of listStillsOnDisk()) {
          if (consumedStills.has(stillFile)) continue;
          consumedStills.add(stillFile);
          const idx = steps.length + 1;
          const label = stillFile.replace(/^\d+-/, "").replace(/\.png$/i, "");
          const dstRel = `assets/${id.toLowerCase()}-${String(idx).padStart(2, "0")}-${label || "step"}.png`;
          cpSync(join(outDir, "stills", stillFile), join(outDir, dstRel));
          steps.push({
            index: idx,
            title: label.replace(/-/g, " ") || `Step ${idx}`,
            caption: label.replace(/-/g, " ") || `Step ${idx}`,
            imageFile: dstRel,
            stillFile: `stills/${stillFile}`,
          });
        }
      } else {
        for (const f of listStillsOnDisk()) consumedStills.add(f);
      }

      const record: DossierJourneyRecord = {
        id,
        title,
        actorAndChannel,
        invariantsCovered,
        summary,
        steps,
        deliverables,
        ...(video && existsSync(join(outDir, "video.webm")) ? { videoFile: "video.webm" } : {}),
      };

      const journeysPath = join(outDir, "journeys.json");
      const existing: DossierJourneyRecord[] = existsSync(journeysPath)
        ? (JSON.parse(readFileSync(journeysPath, "utf-8")) as DossierJourneyRecord[])
        : [];
      const idx = existing.findIndex((j) => j.id === id);
      if (idx >= 0) existing[idx] = record;
      else existing.push(record);
      writeFileSync(journeysPath, JSON.stringify(existing, null, 2) + "\n");
      activeJourney = null;
      lastStepCaption = "";
      stillsInCurrentStep = 0;
      return `saved journey ${id} (${steps.length} UI steps, ${deliverables.length} deliverables) -> ${journeysPath}`;
    }

    throw new Error("journey <start|step|save> ...");
  };

  const core = createBrowserCore({
    appUrls,
    outDir,
    recordVideo: video,
    enableRecorder: true,
    enableKioskTerminal: true,
    onStep: (_s, step) => {
      lastStepCaption = step.caption;
      stillsInCurrentStep = 0;
    },
    onStill: (_s, savedAbsPaths, stillFlags) => {
      for (const absPath of savedAbsPaths) {
        consumedStills.add(basename(absPath));
      }
      if (!activeJourney || savedAbsPaths.length === 0) return;

      stillsInCurrentStep += 1;
      const primaryStem = basename(savedAbsPaths[0])
        .replace(/^\d+-/, "")
        .replace(/\.png$/i, "")
        .replace(/-/g, " ")
        .trim();

      let baseTitle: string;
      if (typeof stillFlags.title === "string" && stillFlags.title.trim()) {
        baseTitle = stillFlags.title.trim();
      } else if (lastStepCaption) {
        if (stillsInCurrentStep === 1) {
          baseTitle = lastStepCaption;
        } else {
          const normalizedCaption = lastStepCaption
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .trim();
          baseTitle =
            primaryStem && primaryStem !== normalizedCaption
              ? `${lastStepCaption} (${primaryStem})`
              : `${lastStepCaption} (${stillsInCurrentStep})`;
        }
      } else {
        baseTitle = primaryStem || `Step ${activeJourney.steps.length + 1}`;
      }

      const baseCaption =
        typeof stillFlags.caption === "string" && stillFlags.caption.trim()
          ? stillFlags.caption.trim()
          : lastStepCaption || baseTitle;

      mkdirSync(join(outDir, "assets"), { recursive: true });
      for (let i = 0; i < savedAbsPaths.length; i++) {
        const isScrolled = i > 0;
        const title = isScrolled ? `${baseTitle} (scrolled)` : baseTitle;
        const caption = isScrolled ? `${baseCaption} (scrolled)` : baseCaption;
        const index = activeJourney.steps.length + 1;
        const slug =
          title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/(^-|-$)/g, "")
            .slice(0, 36) || "step";
        const dstRel = `assets/${activeJourney.id.toLowerCase()}-${String(index).padStart(2, "0")}-${slug}.png`;
        cpSync(savedAbsPaths[i], join(outDir, dstRel));
        activeJourney.steps.push({
          index,
          title,
          caption,
          imageFile: dstRel,
          stillFile: `stills/${basename(savedAbsPaths[i])}`,
        });
      }
    },
    onCustomCommand: async (cmd, args, cmdFlags) => {
      if (cmd === "info") {
        return [
          `port block: ${process.env.PORT_BLOCK ?? "default"} (offset=${process.env.PORT_OFFSET ?? "0"})`,
          `worktree: ${targetRoot}${tempWorktree ? " (temporary worktree)" : ""}`,
          `outDir: ${outDir}`,
          `video: ${video ? "enabled (.webm + stills)" : "stills-only"}`,
          `checkout: ${appUrls.checkout} (${viteProcesses.has("checkout") ? "running" : "lazy"})`,
          `admin: ${appUrls.admin} (${viteProcesses.has("admin") ? "running" : "lazy"})`,
          `mcp: ${appUrls.mcp} (${viteProcesses.has("mcp") ? "running" : "lazy"})`,
          `emulators: firestore=${fsPort} auth=${authPort} functions=${fnPort} storage=${storagePort}`,
          `active journey: ${activeJourney ? `${activeJourney.id} (${activeJourney.steps.length} steps)` : "(none)"}`,
          `sessions: ${[...core.sessions.keys()].join(", ") || "(none)"}`,
        ].join("\n");
      }
      if (cmd === "seam") {
        return handleSeamCommand(args, cmdFlags, {
          worktreeRoot: targetRoot,
          outDir,
          appUrls,
          core,
          onDeliverableCollected: (d) => {
            activeJourney?.deliverables.push(d);
          },
        });
      }
      if (cmd === "journey") {
        return handleJourneyCommand(args, cmdFlags);
      }
      throw new Error(`Unknown verify command "${cmd}"`);
    },
  });

  const dispatchCommand = async (
    cmd: string,
    args: string[],
    cmdFlags: Record<string, string | boolean>,
  ): Promise<string> => {
    // Lazily start Vite before `open` (including `open` steps inside `batch`).
    if (cmd === "open") {
      await ensureViteServer(resolveAppName(cmdFlags.app ?? args[1]));
    } else if (cmd === "batch") {
      for (const raw of args) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const parsed = parseStepTokens(tokenizeStep(trimmed));
        if (parsed.cmd === "open") {
          await ensureViteServer(resolveAppName(parsed.flags.app ?? parsed.args[1]));
        }
      }
    }

    return core.handle(cmd, args, cmdFlags);
  };

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await core.finishRecorders();
    } catch (err) {
      console.error(`[verify] finishRecorders warning: ${(err as Error).message}`);
    }
    await core.close().catch(() => undefined);
    await stopAllViteAsync();
    rmSync(join(outDir, "driver.json"), { force: true });
    rmSync(registryPath, { force: true });
    try {
      if (existsSync(ACTIVE_STATE_PATH)) {
        const active = JSON.parse(readFileSync(ACTIVE_STATE_PATH, "utf-8")) as {
          outDir?: string;
        };
        if (active.outDir === outDir) {
          rmSync(ACTIVE_STATE_PATH, { force: true });
        }
      }
    } catch {
      // Ignore.
    }
    restoreEnvLocalFromBackupDir(targetRoot, scratchDir);
  };

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      shutdown().finally(() => process.exit(0));
    });
  }

  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      let parsed: {
        cmd?: string;
        args?: string[];
        flags?: Record<string, string | boolean>;
      };
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.statusCode = 400;
        res.end("ERROR: invalid JSON request body");
        return;
      }
      try {
        const { cmd = "", args = [], flags: reqFlags = {} } = parsed;
        if (cmd === "stop") {
          await shutdown();
          res.end("stopped");
          server.close();
          process.exit(0);
        }
        const output = await dispatchCommand(cmd, args, reqFlags);
        res.end(output);
      } catch (err) {
        res.statusCode = 500;
        const msg =
          err instanceof BatchStepError
            ? err.message
            : `ERROR: ${(err as Error).message?.split("\n").slice(0, 12).join("\n")}`;
        res.end(msg);
      }
    });
  });

  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    const state: VerifyDriverState = {
      port,
      pid: process.pid,
      supervisorPid,
      outDir,
      worktreeRoot: targetRoot,
      tempWorktree,
      portBlock: process.env.PORT_BLOCK ?? "default",
      portOffset: Number(process.env.PORT_OFFSET ?? "0"),
      appUrls,
      video,
    };
    pruneDeadDaemonRegistryEntries();
    mkdirSync(DAEMONS_DIR, { recursive: true });
    writeFileSync(registryPath, JSON.stringify(state, null, 2) + "\n");
    writeFileSync(join(outDir, "driver.json"), JSON.stringify(state, null, 2) + "\n");
    mkdirSync(dirname(ACTIVE_STATE_PATH), { recursive: true });
    writeFileSync(ACTIVE_STATE_PATH, JSON.stringify(state, null, 2) + "\n");
    console.log(`[verify] Daemon ready on 127.0.0.1:${port} (${state.portBlock}); outDir=${outDir}`);
  });
}

async function main(): Promise<void> {
  const flags = parseDaemonFlags(process.argv.slice(2));
  if (flags.supervisor) {
    await runSupervisor(flags);
  } else if (flags["under-port-block"]) {
    await runUnderPortBlock(flags);
  } else if (flags.server) {
    await runServer(flags);
  } else {
    console.error("scripts/verify/daemon.ts is started via `npm run verify -- start --out <dir>`");
    process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : err);
    process.exit(1);
  });
}
