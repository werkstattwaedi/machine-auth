// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Reads operations config.jsonc + config.local.jsonc and generates all .env files.
// Run via: npm run generate-env (or npx tsx scripts/generate-env.ts)
//
// With `--emit-test-files`, emits a parallel set of `.env.test` fixtures
// instead of the normal `.env.local` / `.env.development` outputs. These
// fixtures hold only dummy/public values (TEST_FIXTURE_OVERRIDES below)
// and are committed to git so CI runners that cannot clone the operations
// repo can still boot the emulator suite + Playwright for presubmit e2e.
// In this mode an embedded TEST_FIXTURE_CONFIG drives the resolver so the
// command works even without the operations repo present.

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { parsePaymentMethodList } from "../shared/src/payment-methods";
import { resolveOperationsDir } from "./ops-dir.ts";

// --- Types ---

interface VarMapping {
  envVar: string;
  jsonPath: string; // dot-separated, e.g. "firebase.projectId"
}

interface OutputSection {
  comment: string;
  vars: VarMapping[];
}

interface OutputFile {
  path: string; // relative to project root
  source: "production" | "local";
  header: string;
  sections: OutputSection[];
}

// --- Reusable var groups ---

const FUNCTIONS_PARAMS: VarMapping[] = [
  { envVar: "DIVERSIFICATION_SYSTEM_NAME", jsonPath: "functions.diversificationSystemName" },
  { envVar: "LOGIN_ALLOWED_ORIGINS", jsonPath: "functions.loginAllowedOrigins" },
  // Login-code rate-limit knobs (issue #152). Operations-tunable so values
  // can be retuned without a code change; CLAUDE.md keeps the docs.
  { envVar: "LOGIN_PER_EMAIL_WINDOW_MS", jsonPath: "functions.loginPerEmailWindowMs" },
  { envVar: "LOGIN_MAX_CODES_PER_EMAIL", jsonPath: "functions.loginMaxCodesPerEmail" },
  { envVar: "LOGIN_MAX_ATTEMPTS_PER_EMAIL", jsonPath: "functions.loginMaxAttemptsPerEmail" },
  // Kiosk step-up elevation TTL (ADR-0041). Absent key → empty → the
  // built-in 15 min default applies at read time.
  { envVar: "KIOSK_ELEVATION_TTL_MS", jsonPath: "functions.kioskElevationTtlMs" },
  // Checkout domain (issue #248) drives the QR-code deep link printed on
  // price-list PDFs. Reuses `web.checkoutDomain` from the operations
  // config so admin web + functions stay in sync.
  { envVar: "CHECKOUT_DOMAIN", jsonPath: "web.checkoutDomain" },
  // BigQuery stats dataset (ADR-0039). Must be present in the env files
  // even though the code falls back to "stats" — a defineString absent
  // from .env.* makes the functions emulator prompt interactively and
  // hang every test run (the CLAUDE.md port-block gotcha).
  { envVar: "STATS_DATASET", jsonPath: "functions.statsDataset" },
  // Workspace groups behind Freiwilligengruppe / Interne Nutzung (ADR-0053).
  // Absent key → empty → that group isn't synced (its holders stay as they
  // are) — the emulator and a fresh installation run without Workspace.
  { envVar: "USAGE_GROUP_VOLUNTEERING_EMAIL", jsonPath: "functions.usageGroupVolunteeringEmail" },
  { envVar: "USAGE_GROUP_INTERN_EMAIL", jsonPath: "functions.usageGroupInternEmail" },
  // edoobox courses (#842). Empty base URL switches the courses off; staging
  // points at the edoobox sandbox. The key/secret are FUNCTIONS_SECRETS.
  { envVar: "EDOOBOX_API_BASE_URL", jsonPath: "functions.edooboxApiBaseUrl" },
  { envVar: "EDOOBOX_ATTENDANCE_STATUSES", jsonPath: "functions.edooboxAttendanceStatuses" },
  { envVar: "COURSE_OFFICE_EMAIL", jsonPath: "functions.courseOfficeEmail" },
  // MCP server for Claude (ADR-0055). Absent key → empty → the server is
  // off. The staging overlay must set its own origin: it inherits prod's.
  { envVar: "MCP_ORIGIN", jsonPath: "web.mcpOrigin" },
  // Mail domains whose accounts may use it; empty → every account with rights.
  { envVar: "MCP_ACCOUNT_DOMAINS", jsonPath: "web.mcpAccountDomains" },
];

const FUNCTIONS_SECRETS: VarMapping[] = [
  { envVar: "DIVERSIFICATION_MASTER_KEY", jsonPath: "functions.diversificationMasterKey" },
  { envVar: "TERMINAL_KEY", jsonPath: "functions.terminalKey" },
  { envVar: "GATEWAY_API_KEY", jsonPath: "functions.gatewayApiKey" },
  { envVar: "RESEND_API_KEY", jsonPath: "functions.resendApiKey" },
  { envVar: "WALLEE_AUTH_KEY", jsonPath: "functions.walleeAuthKey" },
  { envVar: "EDOOBOX_API_KEY", jsonPath: "functions.edooboxApiKey" },
  { envVar: "EDOOBOX_API_SECRET", jsonPath: "functions.edooboxApiSecret" },
];

const FUNCTIONS_RESEND: VarMapping[] = [
  { envVar: "RESEND_FROM_EMAIL", jsonPath: "functions.resendFromEmail" },
  // Alias prefix of the generated mail templates (ADR-0046): "prod" /
  // "staging"; the publish script in the operations repo reads the same key.
  { envVar: "RESEND_TEMPLATE_ENV", jsonPath: "functions.resendTemplateEnv" },
  // Optional cadence override for the stale-checkout reminder cron (#531).
  // Empty falls back to the built-in "1,7" default at read time.
  { envVar: "CHECKOUT_REMINDER_OFFSET_DAYS", jsonPath: "functions.checkoutReminderOffsetDays" },
  { envVar: "KASSE_EMAIL", jsonPath: "functions.kasseEmail" },
  // Recipient of the daily WARNING-and-above log digest. Empty disables the
  // send (the job still runs and logs what it would have reported).
  { envVar: "LOG_DIGEST_EMAIL", jsonPath: "functions.logDigestEmail" },
];

const VITE_FIREBASE: VarMapping[] = [
  { envVar: "VITE_FIREBASE_API_KEY", jsonPath: "firebase.apiKey" },
  { envVar: "VITE_FIREBASE_AUTH_DOMAIN", jsonPath: "firebase.authDomain" },
  { envVar: "VITE_FIREBASE_PROJECT_ID", jsonPath: "firebase.projectId" },
  { envVar: "VITE_FIREBASE_STORAGE_BUCKET", jsonPath: "firebase.storageBucket" },
  { envVar: "VITE_FIREBASE_MESSAGING_SENDER_ID", jsonPath: "firebase.messagingSenderId" },
  { envVar: "VITE_FIREBASE_APP_ID", jsonPath: "firebase.appId" },
];

const VITE_DEPLOYMENT: VarMapping[] = [
  { envVar: "VITE_CHECKOUT_DOMAIN", jsonPath: "web.checkoutDomain" },
  { envVar: "VITE_FUNCTIONS_REGION", jsonPath: "firebase.region" },
  { envVar: "VITE_LOCALE", jsonPath: "web.locale" },
  { envVar: "VITE_CURRENCY", jsonPath: "web.currency" },
  { envVar: "VITE_ORGANIZATION_NAME", jsonPath: "web.organizationName" },
  // SMS login codes via Firebase phone auth (ADR-0031). Absent key → empty
  // → disabled; set web.smsLoginEnabled: "true" in the operations config to
  // roll out (the Firebase project also needs the phone provider enabled).
  { envVar: "VITE_SMS_LOGIN_ENABLED", jsonPath: "web.smsLoginEnabled" },
  // Marker.io floating "Problem melden" launcher (issue #669). Absent key →
  // empty → hidden (the capture stays reachable via menu + shortcut);
  // config.staging.jsonc sets "true".
  { envVar: "VITE_MARKER_LAUNCHER_VISIBLE", jsonPath: "web.markerLauncherVisible" },
  // Deployment label prefixed to the web tab titles (and, via the kiosk's
  // inject-build-config.mjs, the Electron window/tray title) so staging
  // and local builds are recognisable. Absent key → empty → no prefix;
  // config.staging.jsonc sets "[staging]", config.local.jsonc "[local]".
  { envVar: "VITE_ENV_LABEL", jsonPath: "web.envLabel" },
  // Payment methods offered per client type, comma-separated ids in tab
  // order (shared/src/payment-methods.ts). Absent key → empty → today's
  // default "rechnung,monthly,raisenow". Same keys feed the functions
  // params (FUNCTIONS_PAYMENT) so UI and the close callable agree.
  { envVar: "VITE_PAYMENT_METHODS_KIOSK", jsonPath: "web.paymentMethodsKiosk" },
  { envVar: "VITE_PAYMENT_METHODS_WEB", jsonPath: "web.paymentMethodsWeb" },
];

// The MCP web app (ADR-0055) sends an account without a Google sign-in to the
// admin app to link one.
const VITE_MCP: VarMapping[] = [
  ...VITE_DEPLOYMENT,
  { envVar: "VITE_ADMIN_DOMAIN", jsonPath: "web.adminDomain" },
];

const FUNCTIONS_PAYMENT: VarMapping[] = [
  { envVar: "PAYMENT_IBAN", jsonPath: "web.iban" },
  { envVar: "PAYMENT_RECIPIENT_NAME", jsonPath: "web.paymentRecipientName" },
  { envVar: "PAYMENT_RECIPIENT_STREET", jsonPath: "web.paymentRecipientStreet" },
  { envVar: "PAYMENT_RECIPIENT_POSTAL_CODE", jsonPath: "web.paymentRecipientPostalCode" },
  { envVar: "PAYMENT_RECIPIENT_CITY", jsonPath: "web.paymentRecipientCity" },
  { envVar: "PAYMENT_RECIPIENT_COUNTRY", jsonPath: "web.paymentRecipientCountry" },
  { envVar: "PAYMENT_CURRENCY", jsonPath: "web.currency" },
  { envVar: "RAISENOW_PAYLINK_SOLUTION_ID", jsonPath: "web.raisenowPaylinkSolutionId" },
  { envVar: "PAYMENT_METHODS_KIOSK", jsonPath: "web.paymentMethodsKiosk" },
  { envVar: "PAYMENT_METHODS_WEB", jsonPath: "web.paymentMethodsWeb" },
  // Wallee (ADR-0051, ADR-0056). Environments may share a space; the
  // reference prefix ("P"/"S") tells their payments apart, and "P" makes the
  // server refuse simulated online payments. An empty terminal id switches
  // off the terminal only, any other empty value Wallee altogether. The
  // auth key is the WALLEE_AUTH_KEY secret.
  { envVar: "WALLEE_SPACE_ID", jsonPath: "wallee.spaceId" },
  { envVar: "WALLEE_USER_ID", jsonPath: "wallee.userId" },
  { envVar: "WALLEE_TERMINAL_ID", jsonPath: "wallee.terminalId" },
  { envVar: "WALLEE_REFERENCE_PREFIX", jsonPath: "wallee.referencePrefix" },
];

const GATEWAY: VarMapping[] = [
  { envVar: "GATEWAY_HOST", jsonPath: "gateway.host" },
  { envVar: "GATEWAY_PORT", jsonPath: "gateway.port" },
  { envVar: "MASTER_KEY", jsonPath: "gateway.masterKey" },
  { envVar: "FIREBASE_URL", jsonPath: "gateway.firebaseUrl" },
  { envVar: "GATEWAY_API_KEY", jsonPath: "gateway.gatewayApiKey" },
  // Id the gateway reports its status under (ADR-0045, phase 2c). Absent
  // key → empty → the gateway uses its host name.
  { envVar: "GATEWAY_ID", jsonPath: "gateway.id" },
];

// --- Test fixtures ---
//
// Values used when emitting `.env.test` files (`--emit-test-files`).
// Two sources stack:
//
//   1. `TEST_FIXTURE_CONFIG` — a synthesized operations config with
//      emulator-safe defaults. Mirrors the public + local-overrides
//      shape (firebase emulator project, fake API key, payment / web
//      branding) so the resolver produces sensible values without
//      requiring the operations repo to be cloned.
//
//   2. `TEST_FIXTURE_OVERRIDES` — per-envVar literal overrides applied
//      after `resolveValue`. Used for anything that doesn't naturally
//      come from the config tree (test crypto keys hard-coded in
//      `e2e/global-setup.ts`, dummy Resend / gateway keys
//      that must NEVER hold real production values).
//
// The values below are public-safe by construction:
//   - `TERMINAL_KEY`/`MASTER_KEY` match the e2e seed (`global-setup.ts`)
//     and are inert without an NTAG424 tag personalized with them.
//   - `RESEND_API_KEY` uses the standard test-key prefix.
//   - `RAISENOW_PAYLINK_SOLUTION_ID` uses `test-fake-solution`; the e2e
//     suite doesn't hit RaiseNow.
const TEST_FIXTURE_CONFIG: Record<string, unknown> = {
  firebase: {
    projectId: "oww-maco",
    region: "europe-west6",
    apiKey: "fake-api-key",
    authDomain: "checkout.werkstattwaedi.ch",
    storageBucket: "oww-maco.firebasestorage.app",
    messagingSenderId: "000000000000",
    appId: "1:000000000000:web:000000000000",
  },
  functions: {
    diversificationSystemName: "Oww8820Maco",
    loginAllowedOrigins: "https://localhost:5188,https://localhost:5189",
    loginPerEmailWindowMs: "86400000",
    loginMaxCodesPerEmail: "20",
    loginMaxAttemptsPerEmail: "30",
    kioskElevationTtlMs: "900000",
    resendFromEmail: "OWW CI <ci@test.localhost>",
    resendTemplateEnv: "test",
    kasseEmail: "kasse@test.localhost",
    logDigestEmail: "ops@test.localhost",
    statsDataset: "stats",
  },
  web: {
    checkoutDomain: "localhost:5188",
    adminDomain: "localhost:5189",
    locale: "de-CH",
    currency: "CHF",
    organizationName: "Verein Offene Werkstatt Wädenswil (CI)",
    // E2E exercises the SMS login flow against the Auth emulator.
    smsLoginEnabled: "true",
    // Labels emulator-backed CI/e2e tabs; no test asserts on document.title.
    envLabel: "[ci]",
    // markerLauncherVisible stays unset: the floating launcher would shift
    // the e2e screenshot baselines.
    iban: "CH00 0000 0000 0000 0000 0",
    raisenowPaylinkSolutionId: "test-fake-solution",
    paymentMethodsKiosk: "rechnung,monthly,raisenow",
    paymentMethodsWeb: "rechnung,monthly,raisenow",
    paymentRecipientName: "OWW CI Recipient",
    paymentRecipientStreet: "Teststrasse 1",
    paymentRecipientPostalCode: "0000",
    paymentRecipientCity: "Teststadt",
    paymentRecipientCountry: "CH",
  },
  // Configured, so the terminal paths run in the emulator suite; the
  // tests replace the Wallee API with a fake. Inert ids.
  wallee: {
    spaceId: "100",
    userId: "200",
    terminalId: "300",
    referencePrefix: "P",
  },
  nfc: {
    sdmBaseUrl: "id.test.localhost/",
  },
  gateway: {
    host: "0.0.0.0",
    port: 5000,
    masterKey: "000102030405060708090a0b0c0d0e0f",
    firebaseUrl: "http://127.0.0.1:5101/oww-maco/europe-west6",
    gatewayApiKey: "ci-test-gateway-key",
    deviceHost: "maco-gateway.internal",
    devicePort: 5000,
  },
};

const TEST_FIXTURE_OVERRIDES: Record<string, string> = {
  // Crypto keys baked into the e2e seed (`global-setup.ts`). Inert
  // without an NTAG424 tag personalized with them.
  DIVERSIFICATION_MASTER_KEY: "c025f541727ecd8b6eb92055c88a2a70",
  TERMINAL_KEY: "f5e4b999d5aa629f193a874529c4aa2f",
  // Dummy / standard test prefixes — no real production credentials.
  GATEWAY_API_KEY: "ci-test-gateway-key",
  RESEND_API_KEY: "re_test_fake_ci_key",
  WALLEE_AUTH_KEY: "ci-test-wallee-key",
  EDOOBOX_API_KEY: "ci-test-edoobox-key",
  EDOOBOX_API_SECRET: "ci-test-edoobox-secret",
  // Online payment is off by default, so the apps are tested without it. The
  // server accepts it for online-payment.spec.ts, which switches it on in the
  // page (Wallee is faked, payments/wallee_fake.ts).
  PAYMENT_METHODS_WEB: "rechnung,monthly,raisenow,wallee_web",
  // The emulator serves edoobox from Firestore (courses/edoobox_fake.ts).
  EDOOBOX_API_BASE_URL: "emulator-fake",
};

// --- Helpers ---

function parseJsonc(text: string): Record<string, unknown> {
  // Strip comments while preserving strings that may contain // or /*
  let result = "";
  let i = 0;
  while (i < text.length) {
    // Skip double-quoted strings
    if (text[i] === '"') {
      const start = i;
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++; // skip escaped char
        i++;
      }
      i++; // closing quote
      result += text.slice(start, i);
    } else if (text[i] === "/" && text[i + 1] === "/") {
      // Single-line comment — skip to end of line
      while (i < text.length && text[i] !== "\n") i++;
    } else if (text[i] === "/" && text[i + 1] === "*") {
      // Multi-line comment — skip to */
      i += 2;
      while (i < text.length - 1 && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      result += text[i];
      i++;
    }
  }
  return JSON.parse(result);
}

function resolveValue(config: Record<string, unknown>, jsonPath: string): string {
  const parts = jsonPath.split(".");
  let current: unknown = config;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return "";
    current = (current as Record<string, unknown>)[part];
  }
  if (current == null) return "";
  return String(current);
}

function deepMerge(
  base: Record<string, unknown>,
  overrides: Record<string, unknown>
): Record<string, unknown> {
  const result = { ...base };
  for (const key of Object.keys(overrides)) {
    if (
      typeof result[key] === "object" &&
      result[key] !== null &&
      !Array.isArray(result[key]) &&
      typeof overrides[key] === "object" &&
      overrides[key] !== null &&
      !Array.isArray(overrides[key])
    ) {
      result[key] = deepMerge(
        result[key] as Record<string, unknown>,
        overrides[key] as Record<string, unknown>
      );
    } else {
      result[key] = overrides[key];
    }
  }
  return result;
}

function generateEnvContent(
  config: Record<string, unknown>,
  file: OutputFile,
  overrides: Record<string, string> = {}
): string {
  const lines: string[] = [file.header, ""];

  for (const section of file.sections) {
    lines.push(section.comment);
    for (const { envVar, jsonPath } of section.vars) {
      const value =
        envVar in overrides ? overrides[envVar] : resolveValue(config, jsonPath);
      // A mistake in a payment-method list must fail here, before a deploy,
      // not hide a payment button (web) or refuse every close (functions).
      if (envVar.includes("PAYMENT_METHODS_")) {
        parsePaymentMethodList(value, envVar.endsWith("_KIOSK") ? "kiosk" : "web");
      }
      lines.push(`${envVar}=${value}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

// --- Main ---

function main() {
  const args = process.argv.slice(2);
  const emitTestFiles = args.includes("--emit-test-files");

  const projectRoot = resolve(dirname(new URL(import.meta.url).pathname), "..");

  // Test-file mode is self-contained — it uses the embedded
  // TEST_FIXTURE_CONFIG and does not require the operations repo. This
  // lets CI runners regenerate / verify fixtures without secrets.
  if (emitTestFiles) {
    emitTestFixtures(projectRoot);
    return;
  }

  const configDir = resolveOperationsDir(projectRoot);

  const configPath = resolve(configDir, "config.jsonc");
  const localConfigPath = resolve(configDir, "config.local.jsonc");

  if (!existsSync(configPath)) {
    console.error(
      `Error: ${configPath} not found.\n\n` +
        "Clone the operations repo as a sibling directory:\n" +
        "  cd .. && git clone <operations-repo-url> machine-auth-operations\n\n" +
        "Or set OPERATIONS_CONFIG_DIR to point to your config directory."
    );
    process.exit(1);
  }

  const prodConfig = parseJsonc(readFileSync(configPath, "utf-8"));

  // Environment overlay mode (`--env <name>`, ADR-0034): deep-merge
  // `config.<name>.jsonc` over the base config and emit ONLY the
  // deploy-facing, env-suffixed files (functions/.env.<projectId>,
  // web/apps/*/.env.<name>). Non-destructive — never rewrites the prod
  // `.env.production` / `.env.local` / `.firebaserc`.
  const envName = parseEnvName(args);
  if (envName) {
    generateEnvOverlay({ projectRoot, configDir, prodConfig, envName });
    return;
  }

  const localOverrides = existsSync(localConfigPath)
    ? parseJsonc(readFileSync(localConfigPath, "utf-8"))
    : {};
  const localConfig = deepMerge(prodConfig, localOverrides);

  const projectId = resolveValue(prodConfig, "firebase.projectId");
  if (!projectId) {
    console.error("Error: firebase.projectId is required in config.jsonc");
    process.exit(1);
  }

  const header = "# Generated by scripts/generate-env.ts — do not edit";

  const outputFiles = buildOutputFiles({ projectId, header, mode: "default" });

  // Generate env files
  for (const file of outputFiles) {
    const config = file.source === "local" ? localConfig : prodConfig;
    const content = generateEnvContent(config, file);
    const fullPath = resolve(projectRoot, file.path);
    writeFileSync(fullPath, content);
    console.log(`  ✓ ${file.path}`);
  }

  // Generate .firebaserc. Hosting-target entries for OTHER projects (e.g.
  // staging, applied once via `firebase target:apply` per ADR-0034) are
  // preserved — this runs on every test invocation through the port-block
  // broker, and clobbering the whole file would silently de-configure
  // staging hosting deploys until the targets are re-applied.
  const firebasercPath = resolve(projectRoot, ".firebaserc");
  let foreignTargets: Record<string, unknown> = {};
  if (existsSync(firebasercPath)) {
    try {
      const existing = JSON.parse(readFileSync(firebasercPath, "utf-8"));
      const targets = existing?.targets;
      if (targets && typeof targets === "object" && !Array.isArray(targets)) {
        foreignTargets = Object.fromEntries(
          Object.entries(targets as Record<string, unknown>).filter(
            ([project]) => project !== projectId
          )
        );
      }
    } catch {
      // Malformed .firebaserc — regenerate from scratch.
    }
  }
  const firebaserc = JSON.stringify(
    {
      projects: { default: projectId },
      targets: {
        ...foreignTargets,
        [projectId]: {
          hosting: {
            checkout: [projectId],
            admin: [`${projectId}-admin`],
            // Named even where the site doesn't exist yet: the hosting
            // emulator needs every target of firebase.json, and deploy.sh
            // leaves this one out until web.mcpOrigin is set.
            mcp: [`${projectId}-mcp`],
          },
        },
      },
    },
    null,
    2
  ) + "\n";
  writeFileSync(firebasercPath, firebaserc);
  console.log("  ✓ .firebaserc");

  console.log("\nDone. Generated env files from", configDir);
}

function buildOutputFiles(opts: {
  projectId: string;
  header: string;
  mode: "default" | "test";
}): OutputFile[] {
  const { header, mode } = opts;
  if (mode === "test") {
    // In test mode we only emit the "local" / development variants — the
    // checked-in fixtures are the local-dev equivalents that CI uses to
    // run the emulator suite. Production deploys never read .env.test.
    return [
      {
        path: "functions/.env.test",
        source: "local",
        header,
        sections: [
          { comment: "# Firebase Functions — parameters", vars: FUNCTIONS_PARAMS },
          { comment: "# Firebase Functions — test secrets (emulator only)", vars: FUNCTIONS_SECRETS },
          { comment: "# Firebase Functions — payment config", vars: FUNCTIONS_PAYMENT },
          { comment: "# Firebase Functions — Resend email", vars: FUNCTIONS_RESEND },
        ],
      },
      {
        path: "web/apps/checkout/.env.test",
        source: "local",
        header,
        sections: [
          { comment: "# Firebase (emulator)", vars: VITE_FIREBASE },
          { comment: "# Deployment", vars: VITE_DEPLOYMENT },
        ],
      },
      {
        path: "web/apps/admin/.env.test",
        source: "local",
        header,
        sections: [
          { comment: "# Firebase (emulator)", vars: VITE_FIREBASE },
          { comment: "# Deployment", vars: VITE_DEPLOYMENT },
        ],
      },
      {
        path: "web/apps/mcp/.env.test",
        source: "local",
        header,
        sections: [
          { comment: "# Firebase (emulator)", vars: VITE_FIREBASE },
          { comment: "# Deployment", vars: VITE_MCP },
        ],
      },
    ];
  }

  const { projectId } = opts;
  return [
    {
      path: "functions/.env.local",
      source: "local",
      header,
      sections: [
        { comment: "# Firebase Functions — parameters", vars: FUNCTIONS_PARAMS },
        { comment: "# Firebase Functions — test secrets (emulator only)", vars: FUNCTIONS_SECRETS },
        { comment: "# Firebase Functions — payment config", vars: FUNCTIONS_PAYMENT },
        { comment: "# Firebase Functions — Resend email", vars: FUNCTIONS_RESEND },
      ],
    },
    {
      path: `functions/.env.${projectId}`,
      source: "production",
      header: header + "\n# No FIREBASE_* prefix keys (reserved by Firebase CLI)",
      sections: [
        { comment: "# Firebase Functions — parameters (secrets via Secret Manager)", vars: FUNCTIONS_PARAMS },
        { comment: "# Firebase Functions — payment config", vars: FUNCTIONS_PAYMENT },
        { comment: "# Firebase Functions — Resend email", vars: FUNCTIONS_RESEND },
      ],
    },
    // Checkout app
    {
      path: "web/apps/checkout/.env.development",
      source: "local",
      header,
      sections: [
        { comment: "# Firebase (emulator)", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_DEPLOYMENT },
      ],
    },
    {
      path: "web/apps/checkout/.env.production",
      source: "production",
      header,
      sections: [
        { comment: "# Firebase", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_DEPLOYMENT },
      ],
    },
    // Admin app
    {
      path: "web/apps/admin/.env.development",
      source: "local",
      header,
      sections: [
        { comment: "# Firebase (emulator)", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_DEPLOYMENT },
      ],
    },
    {
      path: "web/apps/admin/.env.production",
      source: "production",
      header,
      sections: [
        { comment: "# Firebase", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_DEPLOYMENT },
      ],
    },
    // MCP app
    {
      path: "web/apps/mcp/.env.development",
      source: "local",
      header,
      sections: [
        { comment: "# Firebase (emulator)", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_MCP },
      ],
    },
    {
      path: "web/apps/mcp/.env.production",
      source: "production",
      header,
      sections: [
        { comment: "# Firebase", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_MCP },
      ],
    },
    {
      path: "maco_gateway/.env.local",
      source: "local",
      header,
      sections: [{ comment: "# MaCo Gateway", vars: GATEWAY }],
    },
    {
      path: "scripts/.env",
      source: "production",
      header,
      sections: [
        { comment: "# Firebase Functions — parameters", vars: FUNCTIONS_PARAMS },
        { comment: "# Firebase", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_DEPLOYMENT },
        {
          comment: "# NFC",
          vars: [{ envVar: "SDM_BASE_URL", jsonPath: "nfc.sdmBaseUrl" }],
        },
        {
          comment: "# Scripts",
          vars: [
            { envVar: "FIREBASE_PROJECT_ID", jsonPath: "firebase.projectId" },
            { envVar: "GATEWAY_DEVICE_HOST", jsonPath: "gateway.deviceHost" },
            { envVar: "GATEWAY_DEVICE_PORT", jsonPath: "gateway.devicePort" },
            // Device-provisioning CLI (sync-device-config.ts) — still needed
            // here even though the functions PARTICLE_TOKEN secret and its
            // env param were retired.
            {
              envVar: "PARTICLE_PRODUCT_ID",
              jsonPath: "functions.particleProductId",
            },
          ],
        },
      ],
    },
  ];
}

/** Parse `--env <name>` or `--env=<name>` from argv; null if absent. */
function parseEnvName(args: string[]): string | null {
  const eq = args.find((a) => a.startsWith("--env="));
  if (eq) return eq.slice("--env=".length) || null;
  const idx = args.indexOf("--env");
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return null;
}

/**
 * Emit the env-suffixed deploy files for a named environment overlay
 * (`--env staging`). Deep-merges `config.<name>.jsonc` over the base
 * config, then writes:
 *   - functions/.env.<projectId>   (Firebase CLI auto-loads on deploy)
 *   - web/apps/checkout/.env.<name> (built via `vite build --mode <name>`)
 *   - web/apps/admin/.env.<name>
 *   - web/apps/mcp/.env.<name>
 *   - maco_gateway/.env.<name>     (run via `GATEWAY_ENV=<name> npm run
 *     dev:gateway`; secrets fetched from Secret Manager, see below)
 * Deliberately does NOT touch the prod `.env.production` / `.firebaserc`
 * so the default (prod) toolchain is never disturbed. See ADR-0034.
 */
function generateEnvOverlay(opts: {
  projectRoot: string;
  configDir: string;
  prodConfig: Record<string, unknown>;
  envName: string;
}): void {
  const { projectRoot, configDir, prodConfig, envName } = opts;
  const overridePath = resolve(configDir, `config.${envName}.jsonc`);
  if (!existsSync(overridePath)) {
    console.error(
      `Error: ${overridePath} not found.\n\n` +
        `The --env ${envName} overlay needs a config.${envName}.jsonc in the ` +
        `operations repo holding just the values that differ from config.jsonc ` +
        `(at minimum firebase.projectId, the target project's SDK config, and ` +
        `the web.*Domain values).`
    );
    process.exit(1);
  }

  const envConfig = deepMerge(
    prodConfig,
    parseJsonc(readFileSync(overridePath, "utf-8"))
  );

  const projectId = resolveValue(envConfig, "firebase.projectId");
  if (!projectId) {
    console.error(
      `Error: firebase.projectId is required (config.jsonc or config.${envName}.jsonc)`
    );
    process.exit(1);
  }

  const header = `# Generated by scripts/generate-env.ts --env ${envName} — do not edit`;
  const files: OutputFile[] = [
    {
      path: `functions/.env.${projectId}`,
      source: "production",
      header: header + "\n# No FIREBASE_* prefix keys (reserved by Firebase CLI)",
      sections: [
        { comment: "# Firebase Functions — parameters (secrets via Secret Manager)", vars: FUNCTIONS_PARAMS },
        { comment: "# Firebase Functions — payment config", vars: FUNCTIONS_PAYMENT },
        { comment: "# Firebase Functions — Resend email", vars: FUNCTIONS_RESEND },
      ],
    },
    {
      path: `web/apps/checkout/.env.${envName}`,
      source: "production",
      header,
      sections: [
        { comment: "# Firebase", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_DEPLOYMENT },
      ],
    },
    {
      path: `web/apps/admin/.env.${envName}`,
      source: "production",
      header,
      sections: [
        { comment: "# Firebase", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_DEPLOYMENT },
      ],
    },
    {
      path: `web/apps/mcp/.env.${envName}`,
      source: "production",
      header,
      sections: [
        { comment: "# Firebase", vars: VITE_FIREBASE },
        { comment: "# Deployment", vars: VITE_MCP },
      ],
    },
  ];

  for (const file of files) {
    const content = generateEnvContent(envConfig, file);
    writeFileSync(resolve(projectRoot, file.path), content);
    console.log(`  ✓ ${file.path}`);
  }

  emitGatewayEnv({ projectRoot, prodConfig, envConfig, envName, projectId, header });

  console.log(
    `\nDone. Generated ${envName} env files for project ${projectId} from ${configDir}.\n` +
      `  Build web:  npx vite build --mode ${envName}   (per app)\n` +
      `  Deploy:     firebase deploy --project ${projectId}\n` +
      `  Gateway:    GATEWAY_ENV=${envName} npm run dev:gateway`
  );
}

/**
 * Emit `maco_gateway/.env.<name>` so a locally started gateway can talk to
 * the overlay environment (deploys to the Pi still go through
 * `scripts/deploy/deploy-gateway.ts`). FIREBASE_URL comes from the merged config;
 * MASTER_KEY / GATEWAY_API_KEY come from Secret Manager in the BASE
 * project — environments share secret values (ADR-0034) and the base
 * project is their canonical home. A fetch failure skips this file with a
 * warning (a partial gateway env fails at runtime in confusing ways) but
 * never fails the web/functions emission above.
 */
function emitGatewayEnv(opts: {
  projectRoot: string;
  prodConfig: Record<string, unknown>;
  envConfig: Record<string, unknown>;
  envName: string;
  projectId: string;
  header: string;
}): void {
  const { projectRoot, prodConfig, envConfig, envName, projectId, header } = opts;
  const relPath = `maco_gateway/.env.${envName}`;
  const baseProjectId = resolveValue(prodConfig, "firebase.projectId");
  const masterKey = fetchSecret("GATEWAY_ASCON_MASTER_KEY", baseProjectId);
  const gatewayApiKey = fetchSecret("GATEWAY_API_KEY", baseProjectId);
  if (masterKey === null || gatewayApiKey === null) {
    console.warn(
      `  ⚠ Skipped ${relPath} — could not read gateway secrets from Secret ` +
        `Manager (project ${baseProjectId}). Check \`gcloud auth list\` and ` +
        `re-run to emit the gateway env.`
    );
    return;
  }
  // Optional (ADR-0054): absent → Shelly requests go without auth.
  const shellyPassword = fetchSecret("SHELLY_PASSWORD", baseProjectId);
  // GATEWAY_HOST/GATEWAY_PORT are deliberately omitted: main.py defaults
  // them (0.0.0.0:5000), and an empty GATEWAY_PORT= would crash int().
  const content = [
    header,
    `# Run a local gateway against ${projectId}:`,
    `#   GATEWAY_ENV=${envName} npm run dev:gateway`,
    "",
    "# MaCo Gateway",
    `FIREBASE_URL=${resolveValue(envConfig, "gateway.firebaseUrl")}`,
    `MASTER_KEY=${masterKey}`,
    `GATEWAY_API_KEY=${gatewayApiKey}`,
    `GATEWAY_ID=${resolveValue(envConfig, "gateway.id")}`,
    ...(shellyPassword ? [`SHELLY_PASSWORD=${shellyPassword}`] : []),
    "",
  ].join("\n");
  writeFileSync(resolve(projectRoot, relPath), content);
  console.log(`  ✓ ${relPath}`);
}

/** `gcloud secrets versions access latest`, or null on any failure. */
function fetchSecret(name: string, projectId: string): string | null {
  try {
    return execSync(
      `gcloud secrets versions access latest --secret=${name} --project=${projectId}`,
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
  } catch {
    return null;
  }
}

function emitTestFixtures(projectRoot: string) {
  const projectId = resolveValue(TEST_FIXTURE_CONFIG, "firebase.projectId");
  const header =
    "# Generated by scripts/generate-env.ts --emit-test-files — do not edit\n" +
    "# Committed to git so CI runners can boot emulators + Playwright\n" +
    "# without the operations repo. Contains only dummy / public values.";

  const outputFiles = buildOutputFiles({ projectId, header, mode: "test" });

  for (const file of outputFiles) {
    const content = generateEnvContent(
      TEST_FIXTURE_CONFIG,
      file,
      TEST_FIXTURE_OVERRIDES
    );
    const fullPath = resolve(projectRoot, file.path);
    writeFileSync(fullPath, content);
    console.log(`  ✓ ${file.path}`);
  }

  console.log("\nDone. Emitted .env.test fixtures.");
}

main();
