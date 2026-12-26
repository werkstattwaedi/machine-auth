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
import { existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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
  const control = process.env.WALKTHROUGH_CONTROL;
  // A pattern for Playwright: whole name, or `online` would play `pay-online` too.
  const only = `/${script.replace(".", "\\.").replace(".ts", "\\.ts")}$`;
  const vite = await serve();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      stop(vite);
      process.exit(130);
    });
  }
  const play = () =>
    spawnSync("npx", ["playwright", "test", "-c", "playwright.walkthrough.config.ts", only], {
      stdio: "inherit",
    }).status ?? 1;
  try {
    let status = play();
    if (!control) return status;
    const again = join(control, "again");
    const quit = join(control, "stop");
    for (;;) {
      console.log(`TAKE-DONE status=${status} (next: touch ${again} or ${quit})`);
      while (!existsSync(again) && !existsSync(quit)) await sleep(300);
      if (existsSync(quit)) {
        rmSync(quit);
        return status;
      }
      rmSync(again);
      status = play();
    }
  } finally {
    stop(vite);
  }
}

process.exit(await main());
