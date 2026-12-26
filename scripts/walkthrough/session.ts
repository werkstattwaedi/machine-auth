// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Runs inside the emulators, in `web/apps/<app>`: serves the app and plays
 * the walkthrough script, again and again with `--keep`. Started by
 * `scripts/run-walkthrough.ts`.
 *
 * It starts Vite itself, not through Playwright's `webServer`: the server
 * then stays up between takes, and a port that is already taken is an error
 * instead of another checkout's app in the recording.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { nextRequest } from "./control.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function listening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host: "localhost" });
    socket.setTimeout(1000);
    const end = (open: boolean) => {
      socket.destroy();
      done(open);
    };
    socket.on("connect", () => end(true));
    socket.on("error", () => end(false));
    socket.on("timeout", () => end(false));
  });
}

async function serve(): Promise<ChildProcess> {
  const { default: config } = (await import(
    pathToFileURL(resolve("playwright.dossier.config.ts")).href
  )) as { default: { webServer: { command: string; url: string; env: Record<string, string> } } };
  const { command, url, env } = config.webServer;
  const port = Number(new URL(url).port);
  if (await listening(port)) {
    throw new Error(`port ${port} is in use: another walkthrough or dossier is running (or left its server behind)`);
  }
  const vite = spawn(`${command} --strictPort`, {
    shell: true,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  for (let i = 0; i < 120; i++) {
    if (vite.exitCode !== null) throw new Error(`the app's server stopped (${vite.exitCode})`);
    if (await listening(port)) return vite;
    await sleep(500);
  }
  stop(vite);
  throw new Error("the app's server did not come up within a minute");
}

/** The whole group: `npx` and the shell stand between us and Vite. */
function stop(vite: ChildProcess): void {
  try {
    process.kill(-vite.pid!, "SIGTERM");
  } catch {
    // Already gone.
  }
}

async function main(): Promise<number> {
  const script = process.env.WALKTHROUGH_SCRIPT!;
  const source = process.env.WALKTHROUGH_SOURCE!;
  const out = process.env.WALKTHROUGH_OUT!;
  const control = process.env.WALKTHROUGH_CONTROL;
  // A pattern for Playwright: whole name, or `online` would play `pay-online` too.
  const only = `/${script.replaceAll(".", "\\.")}$`;
  const vite = await serve();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      stop(vite);
      process.exit(130);
    });
  }
  const play = (stills: boolean) => {
    const from = Date.now();
    // Before the take, not in it: one that fails early must not leave the
    // last recording, or a verdict about it, to be taken for this one.
    for (const old of ["stills", "clips", "video.webm", "steps.json", "../verdict.json", "../page"]) {
      rmSync(join(out, old), { recursive: true, force: true });
    }
    // The version before plays today's script, as it is by now.
    if (resolve("e2e", script) !== source) copyFileSync(source, resolve("e2e", script));
    const take = spawnSync("npx", ["playwright", "test", "-c", "playwright.walkthrough.config.ts", only], {
      encoding: "utf8",
      env: { ...process.env, WALKTHROUGH_STILLS: stills ? "1" : "" },
    });
    writeFileSync(join(out, "take.log"), take.stdout + take.stderr);
    const status = take.status ?? 1;
    console.log(`TAKE-DONE status=${status} seconds=${Math.round((Date.now() - from) / 1000)}`);
    return status;
  };
  try {
    let status = play(process.env.WALKTHROUGH_STILLS === "1");
    if (!control) return status;
    for (let seen = 0; ; await sleep(300)) {
      const request = nextRequest(control, seen);
      if (request.kind === "stop") return status;
      if (request.kind === "none") continue;
      seen = request.stamp;
      if (request.kind === "take") {
        status = play(request.stills);
      } else {
        writeFileSync(join(out, "take.log"), `"${request.word}" is not a take: write stills or video\n`);
        console.log("TAKE-DONE status=2 seconds=0");
      }
    }
  } finally {
    stop(vite);
  }
}

process.exit(await main());
