// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { defineConfig } from "@playwright/test"
import dossier from "./playwright.dossier.config"

/** Plays one `e2e/*.walkthrough.ts` (ADR-0059); see `scripts/run-walkthrough.ts`. */
export default defineConfig({
  ...dossier,
  testMatch: /\.walkthrough\.ts$/,
  // scripts/walkthrough/session.ts serves the app.
  webServer: undefined,
  timeout: 600_000,
  reporter: "line",
  outputDir: "./test-results/walkthrough",
  use: {
    ...dossier.use,
    locale: "de-CH",
    timezoneId: "Europe/Zurich",
    trace: "off",
    screenshot: "off",
    // A script that waits for something that never comes says so.
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },
  projects: [
    {
      // Another view: `test.use({ viewport, isMobile: false, hasTouch: false })`.
      name: "phone",
      use: {
        browserName: "chromium",
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
})
