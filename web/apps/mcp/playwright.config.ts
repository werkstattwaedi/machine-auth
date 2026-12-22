// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { defineConfig } from "@playwright/test"

import { parseShard } from "../../../scripts/e2e-shard.ts"
import { APP_ORIGIN } from "./e2e/helpers.ts"

// No web server of its own: the Hosting emulator serves the built app with the
// rewrites and headers of firebase.json (scripts/port-block-hosting.ts), so
// app, OAuth and MCP endpoint share one address as they do when deployed.
// `npm run test:e2e` builds it first.
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false, // sequential: tests share emulator state
  workers: 1,
  shard: parseShard(process.env.PLAYWRIGHT_SHARD) ?? null,
  // CI-only retry; see the checkout config for the rationale.
  retries: process.env.CI ? 1 : 0,
  updateSnapshots:
    process.env.PLAYWRIGHT_UPDATE_SNAPSHOTS === "true" ? "all" : undefined,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: APP_ORIGIN,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 1280, height: 720 },
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
})
