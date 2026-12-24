// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { defineConfig } from "@playwright/test"
import base, { E2E_PORTS } from "./playwright.config"

const DOSSIER_VITE_PORT = Number(process.env.DOSSIER_CHECKOUT_PORT ?? 5288)

export default defineConfig({
  ...base,
  testMatch: /\.dossier\.ts$/,
  testIgnore: [],
  globalTeardown: undefined,
  shard: null,
  retries: 0,
  timeout: 120_000,
  use: {
    ...base.use,
    baseURL: `https://localhost:${DOSSIER_VITE_PORT}`,
  },
  webServer: base.webServer && !Array.isArray(base.webServer)
    ? {
        ...base.webServer,
        command: `npx vite --port ${DOSSIER_VITE_PORT}`,
        url: `https://localhost:${DOSSIER_VITE_PORT}`,
        env: {
          ...base.webServer.env,
          VITE_EMULATOR_AUTH_PORT: String(E2E_PORTS.auth),
          VITE_EMULATOR_FIRESTORE_PORT: String(E2E_PORTS.firestore),
          VITE_EMULATOR_FUNCTIONS_PORT: String(E2E_PORTS.functions),
          VITE_CHECKOUT_DOMAIN: `localhost:${DOSSIER_VITE_PORT}`,
          VITE_PAYMENT_METHODS_KIOSK: "wallee_terminal,rechnung,monthly",
          VITE_PAYMENT_METHODS_WEB: "rechnung,monthly,wallee_web",
        },
      }
    : base.webServer,
  projects: [
    {
      name: "desktop",
      use: { browserName: "chromium", viewport: { width: 1280, height: 800 } },
    },
  ],
})
