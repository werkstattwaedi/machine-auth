// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import path from "path"
import { defineConfig, loadEnv } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { TanStackRouterVite } from "@tanstack/router-plugin/vite"
import { viteBuildVersion } from "../../../scripts/deploy/build-version.ts"

/**
 * The one part of the content security policy that differs per installation:
 * Firebase Auth's hidden frame. The rest is in firebase.json, which allows
 * any https frame; both apply, so together only these can be shown.
 */
function frameSources(authDomain: string) {
  // The e2e build talks to the Auth emulator.
  const emulator = process.env.NODE_ENV === "development" ? " http://127.0.0.1:*" : ""
  return {
    name: "oww-frame-sources",
    apply: "build" as const,
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: {
          "http-equiv": "Content-Security-Policy",
          content: `frame-src 'self' https://${authDomain}${emulator}`,
        },
        injectTo: "head-prepend" as const,
      },
    ],
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname)
  const functions =
    `http://127.0.0.1:${env.VITE_EMULATOR_FUNCTIONS_PORT || "5001"}` +
    `/${env.VITE_FIREBASE_PROJECT_ID}/europe-west6/mcp`

  return {
    plugins: [
      // Release version in the bundle + /version.json (ADR-0045).
      viteBuildVersion(),
      frameSources(env.VITE_FIREBASE_AUTH_DOMAIN),
      TanStackRouterVite({ quoteStyle: "double" }),
      react(),
      tailwindcss(),
    ],
    server: {
      port: 5175,
      strictPort: true,
      // One address for the app and the server Claude talks to, as Hosting
      // does it. Plain http, unlike the other apps: Claude Code would refuse
      // a self-signed certificate.
      proxy: {
        "^/(mcp/?|oauth/[^?]*|\\.well-known/[^?]*)(\\?.*)?$": {
          target: functions,
          changeOrigin: true,
        },
      },
    },
    // `@oww/shared` is CommonJS (ADR-0027): the dev server finds its named
    // exports only once it is pre-bundled.
    optimizeDeps: {
      include: ["@oww/shared"],
    },
    build: {
      rolldownOptions: {
        output: {
          manualChunks(id) {
            if (id.includes("node_modules/react-dom/") || id.includes("node_modules/react/")) {
              return "vendor-react"
            }
            if (id.includes("node_modules/firebase/") || id.includes("node_modules/@firebase/")) {
              return "vendor-firebase"
            }
            if (id.includes("node_modules/@tanstack/")) {
              return "vendor-router"
            }
          },
        },
      },
    },
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
        "@modules": path.resolve(__dirname, "../../modules"),
      },
    },
  }
})
