// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Shared persistent Playwright session, dialog-aware smart locator, kiosk
 * Electron bridge stub, batch step runner, and offscreen recorder integration
 * (ADR-0059). Consumed by both `machine-auth` (`npm run verify`) and
 * `machine-auth-operations` (`npm run agent`).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, BrowserType, Locator, Page } from "@playwright/test";
import { Recorder } from "./recorder.ts";
import type { RecordedRunManifest, RecordedStep } from "./types.ts";

export class BatchStepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BatchStepError";
  }
}

export interface BrowserSession {
  name: string;
  app: string;
  baseUrl: string;
  context: BrowserContext;
  page: Page;
  problems: string[];
  /** Opened with `--kiosk`: appends `?kiosk` on relative navigations and installs `window.bridge`. */
  kiosk: boolean;
  /** Opened with `--mobile`: 390×844 touch viewport. */
  mobile: boolean;
  /** Attached walkthrough/dossier recorder when recording is enabled. */
  recorder?: Recorder;
}

export interface BrowserCoreOptions {
  appUrls: Record<string, string>;
  outDir: string;
  /**
   * Default `false` for staging smoke (preserving flat `NN-session-label.png` evidence);
   * set `true` for emulator `verify` so `step`/`still` attach a `Recorder` automatically.
   */
  enableRecorder?: boolean;
  /** When `true`, attaches `Recorder` in filmed `.webm` screencast mode. */
  recordVideo?: boolean;
  /** Allow self-signed TLS certs (defaults to true for localhost/127.0.0.1 baseURLs, false otherwise). */
  ignoreHTTPSErrors?: boolean;
  kioskBearer?: () => string | null | Promise<string | null>;
  enableKioskTerminal?: boolean;
  chromium?: BrowserType;
  onSessionCreated?: (session: BrowserSession) => Promise<void> | void;
  onStep?: (session: BrowserSession, step: RecordedStep) => Promise<void> | void;
  onStill?: (
    session: BrowserSession,
    savedAbsPaths: string[],
    flags: Record<string, string | boolean>,
  ) => Promise<void> | void;
  onCustomCommand?: (
    cmd: string,
    args: string[],
    flags: Record<string, string | boolean>,
  ) => Promise<string | undefined>;
}

export interface BrowserCore {
  readonly sessions: Map<string, BrowserSession>;
  readonly outDir: string;
  getBrowser(): Promise<Browser>;
  session(name: string): BrowserSession;
  ensureRecorder(
    session: BrowserSession,
    opts?: { filmed?: boolean; outDir?: string },
  ): Promise<Recorder>;
  look(name: string, label?: string, full?: boolean): Promise<string>;
  nextShotPath(suffix: string): string;
  handle(
    cmd: string,
    args: string[],
    flags: Record<string, string | boolean>,
  ): Promise<string>;
  finishRecorders(): Promise<Record<string, RecordedRunManifest>>;
  close(): Promise<void>;
}

const BOOLEAN_FLAGS = new Set([
  "kiosk",
  "mobile",
  "full",
  "scrolled",
  "video",
  "record",
  "terminal",
  "no-mail",
]);

export function tokenizeStep(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (
        ch === "\\" &&
        quote === '"' &&
        i + 1 < line.length &&
        (line[i + 1] === '"' || line[i + 1] === "\\")
      ) {
        cur += line[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        tokens.push(cur);
        cur = "";
        started = false;
      }
    } else {
      cur += ch;
      started = true;
    }
  }
  if (quote) throw new Error(`Unclosed ${quote} in batch step: ${line}`);
  if (started) tokens.push(cur);
  return tokens;
}

export function parsePrNumbers(raw: string | boolean | undefined): number[] | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === true) {
    throw new Error("step --prs requires one or more PR numbers (e.g. `--prs 926,927`)");
  }
  const nums = [
    ...new Set(
      raw
        .split(/[\s,]+/)
        .map((tok) => tok.replace(/^#/, "").trim())
        .filter(Boolean)
        .map((tok) => {
          if (!/^\d+$/.test(tok)) {
            throw new Error(`Invalid PR number "${tok}" in --prs "${raw}"`);
          }
          const n = Number(tok);
          if (!Number.isSafeInteger(n) || n <= 0) {
            throw new Error(`Invalid PR number "${tok}" in --prs "${raw}"`);
          }
          return n;
        }),
    ),
  ];
  if (nums.length === 0) {
    throw new Error("step --prs requires one or more PR numbers (e.g. `--prs 926,927`)");
  }
  return nums;
}

export function parseStepTokens(tokens: string[]): {
  cmd: string;
  args: string[];
  flags: Record<string, string | boolean>;
} {
  const [cmd = "", ...rest] = tokens;
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith("--")) {
      const raw = tok.slice(2);
      const eq = raw.indexOf("=");
      if (eq > 0) {
        const key = raw.slice(0, eq);
        const val = raw.slice(eq + 1);
        flags[key] = val === "true" ? true : val === "false" ? false : val;
        continue;
      }
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--") && !BOOLEAN_FLAGS.has(raw)) {
        flags[raw] = next;
        i++;
      } else {
        flags[raw] = true;
      }
    } else {
      args.push(tok);
    }
  }
  return { cmd, args, flags };
}

/**
 * Returns a raw JS string (never a serialized TS function, avoiding esbuild/tsx
 * `__name is not defined` page errors) installing `window.bridge` for kiosk mode.
 * Supports virtual NFC taps (`window.__smokeNfcTap`) and optional simulated
 * LTI payment terminal taps (`window.__approveTerminalTap` / `window.__declineTerminalTap`).
 */
export function kioskBridgeScript(opts?: {
  bearer?: string | null;
  enableTerminal?: boolean;
}): string {
  const bearer = opts?.bearer ?? null;
  const enableTerminal = !!opts?.enableTerminal;
  const features = enableTerminal ? ["nfc", "payment-terminal"] : ["nfc"];

  return `(() => {
  const nfc = new Set();
  const terminalEvents = new Set();
  const noop = () => () => {};
  window.__smokeNfcTap = (event) => {
    nfc.forEach((cb) => cb(event));
    return nfc.size;
  };
  let resolveTerminal = null;
  let pendingOutcome = null;
  let activeReq = null;
  ${
    enableTerminal
      ? `window.__terminalPayReady = false;
  const finishTerminal = (outcome, extra) => {
    const req = activeReq;
    const res = Object.assign(
      {
        outcome,
        reference: req && req.reference ? req.reference : "",
      },
      outcome === "approved" && req && typeof req.amountRappen === "number"
        ? { amountAuthRappen: req.amountRappen }
        : {},
      extra || {}
    );
    if (resolveTerminal) {
      const r = resolveTerminal;
      resolveTerminal = null;
      activeReq = null;
      window.__terminalPayReady = false;
      r(res);
    } else {
      pendingOutcome = { outcome, extra: extra || {} };
    }
    return res;
  };
  window.__approveTerminalTap = (extra) => finishTerminal("approved", extra);
  window.__declineTerminalTap = (extra) => finishTerminal("declined", extra);`
      : ""
  }
  window.bridge = {
    mode: "kiosk",
    version: "verify-bridge",
    features: ${JSON.stringify(features)},
    bearer: async () => ${JSON.stringify(bearer)},
    resetSession: async () => {},
    getUrl: async () => window.location.href,
    onUrlChange: noop,
    onOpenOverlay: noop,
    notifyPaymentConfirmed: () => {},
    onPaymentConfirmed: noop,
    onNfcTag: (cb) => {
      nfc.add(cb);
      return () => nfc.delete(cb);
    },
    requestStartOver: () => {},
    ackStartOver: () => {},
    onStartOverRequest: noop,
    onStartOverAck: noop,
    onReloadCheckout: noop,
    onTerminalEvent: (cb) => {
      terminalEvents.add(cb);
      return () => terminalEvents.delete(cb);
    },
    terminalAbort: async () => {
      ${
        enableTerminal
          ? `terminalEvents.forEach((cb) => cb({ type: "aborted" }));
      if (resolveTerminal) finishTerminal("aborted");
      return true;`
          : "return false;"
      }
    },
    terminalPay: (req) => {
      ${
        enableTerminal
          ? `activeReq = req || null;
      window.__terminalPayReady = true;
      terminalEvents.forEach((cb) => cb({ type: "started" }));
      if (pendingOutcome) {
        const p = pendingOutcome;
        pendingOutcome = null;
        const res = Object.assign(
          {
            outcome: p.outcome,
            reference: req && req.reference ? req.reference : "",
          },
          p.outcome === "approved" && req && typeof req.amountRappen === "number"
            ? { amountAuthRappen: req.amountRappen }
            : {},
          p.extra || {}
        );
        activeReq = null;
        return Promise.resolve(res);
      }
      return new Promise((resolve) => {
        resolveTerminal = resolve;
      });`
          : `return Promise.resolve({
        outcome: "unavailable",
        reference: req && req.reference ? req.reference : "",
      });`
      }
    },
  };
})();`;
}

/**
 * Appends `?kiosk` on relative paths for kiosk sessions (preserving hashes and
 * existing query params) because the checkout app only switches to its kiosk UI
 * when the `kiosk` query parameter is present.
 */
export function kioskPath(isKiosk: boolean, path: string): string {
  if (!isKiosk || /^https?:/i.test(path)) return path;
  const hashIdx = path.indexOf("#");
  const withoutHash = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const hash = hashIdx >= 0 ? path.slice(hashIdx) : "";
  const qIdx = withoutHash.indexOf("?");
  const base = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const query = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";
  if (new URLSearchParams(query).has("kiosk")) return path;
  return `${base}?${query ? `${query}&` : ""}kiosk${hash}`;
}

type QueryRoot = Page | Locator;
export type LocateMode = "action" | "fill" | "any";

const KNOWN_TARGET_KINDS = new Set(["testid", "label", "text", "placeholder", "css", "role"]);
const ACTION_ROLES = [
  "button",
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "checkbox",
  "radio",
  "switch",
  "combobox",
] as const;
const FILL_ROLES = ["textbox", "spinbutton", "searchbox", "combobox"] as const;

function visibleOnly(page: Page, loc: Locator): Locator {
  return loc.and(page.locator(":visible"));
}

function unionRoles(
  root: QueryRoot,
  roles: readonly string[],
  name: string,
  exact: boolean,
): Locator {
  const [first, ...rest] = roles;
  let loc = root.getByRole(first as Parameters<Page["getByRole"]>[0], { name, exact });
  for (const r of rest) {
    loc = loc.or(root.getByRole(r as Parameters<Page["getByRole"]>[0], { name, exact }));
  }
  return loc;
}

/**
 * When a modal `alertdialog` or `dialog` (incl. sheets/drawers) is open, match
 * inside the topmost modal first so background buttons sharing the same label
 * ("Weiter", "Abbrechen", "Anmelden") never hijack clicks.
 */
async function activeScopes(page: Page): Promise<QueryRoot[]> {
  const scopes: QueryRoot[] = [];
  const alertDialogs = page.locator('[role="alertdialog"]:visible');
  const alertCount = await alertDialogs.count();
  if (alertCount > 0) scopes.push(alertDialogs.nth(alertCount - 1));
  const dialogs = page.locator('[role="dialog"]:visible, dialog[open]:visible');
  const dialogCount = await dialogs.count();
  if (dialogCount > 0) scopes.push(dialogs.nth(dialogCount - 1));
  scopes.push(page);
  return scopes;
}

async function firstVisibleMatch(page: Page, candidates: Locator[]): Promise<Locator | null> {
  for (const cand of candidates) {
    const vis = visibleOnly(page, cand);
    if ((await vis.count()) > 0) return vis.first();
  }
  return null;
}

/**
 * Smart locator supporting `testid=x` · `label=x` · `text=x` · `role=button|Name` ·
 * `placeholder=x` · `css=x` · or a bare control/field name (scoped to open dialogs
 * first, tolerant of required-field `" *"` suffixes, and prioritizing interactive
 * roles over headings/text on `action` and form controls on `fill`).
 */
export async function locate(
  page: Page,
  target: string,
  mode: LocateMode = "action",
): Promise<Locator> {
  const eq = target.indexOf("=");
  const kind = eq > 0 ? target.slice(0, eq) : "";
  const value = eq > 0 ? target.slice(eq + 1) : target;

  if (KNOWN_TARGET_KINDS.has(kind)) {
    if (kind === "css") {
      const raw = page.locator(value);
      if (mode !== "any") {
        const hit = await firstVisibleMatch(page, [raw]);
        if (hit) return hit;
      }
      return raw.first();
    }
    const scopes = mode === "any" ? [page] : await activeScopes(page);
    if (mode !== "any") {
      for (const root of scopes) {
        const cands: Locator[] =
          kind === "testid"
            ? [root.getByTestId(value)]
            : kind === "placeholder"
              ? [root.getByPlaceholder(value)]
              : kind === "label"
                ? (() => {
                    const clean = value.replace(/\s*\*\s*$/, "");
                    return [
                      root.getByLabel(clean, { exact: true }),
                      root.getByLabel(clean, { exact: false }),
                    ];
                  })()
                : kind === "text"
                  ? [root.getByText(value, { exact: true }), root.getByText(value)]
                  : (() => {
                      const sep = value.search(/[|:]/);
                      const role = sep >= 0 ? value.slice(0, sep) : value;
                      const name = sep >= 0 ? value.slice(sep + 1) : "";
                      const r = role as Parameters<Page["getByRole"]>[0];
                      return name
                        ? [root.getByRole(r, { name, exact: true }), root.getByRole(r, { name })]
                        : [root.getByRole(r)];
                    })();
        const hit = await firstVisibleMatch(page, cands);
        if (hit) return hit;
      }
    }
    switch (kind) {
      case "testid":
        return visibleOnly(page, page.getByTestId(value)).first();
      case "placeholder":
        return visibleOnly(page, page.getByPlaceholder(value)).first();
      case "label":
        return visibleOnly(
          page,
          page.getByLabel(value.replace(/\s*\*\s*$/, ""), { exact: false }),
        ).first();
      case "text":
        return visibleOnly(page, page.getByText(value)).first();
      case "role": {
        const sep = value.search(/[|:]/);
        const role = sep >= 0 ? value.slice(0, sep) : value;
        const name = sep >= 0 ? value.slice(sep + 1) : "";
        return visibleOnly(
          page,
          page.getByRole(role as Parameters<Page["getByRole"]>[0], name ? { name } : {}),
        ).first();
      }
    }
  }

  if (mode === "any") {
    return visibleOnly(
      page,
      unionRoles(page, ACTION_ROLES, target, false).or(page.getByText(target)),
    ).first();
  }

  const scopes = await activeScopes(page);
  if (mode === "fill") {
    const clean = target.replace(/\s*\*\s*$/, "");
    for (const root of scopes) {
      const hit = await firstVisibleMatch(page, [
        root.getByLabel(clean, { exact: true }),
        root.getByLabel(clean, { exact: false }),
        unionRoles(root, FILL_ROLES, clean, true),
        unionRoles(root, FILL_ROLES, clean, false),
        root.getByPlaceholder(clean),
      ]);
      if (hit) return hit;
    }
    return visibleOnly(
      page,
      page
        .getByLabel(clean, { exact: false })
        .or(unionRoles(page, FILL_ROLES, clean, false))
        .or(page.getByPlaceholder(clean)),
    ).first();
  }

  for (const root of scopes) {
    const hit = await firstVisibleMatch(page, [
      unionRoles(root, ACTION_ROLES, target, true),
      unionRoles(root, ACTION_ROLES, target, false),
      root.getByText(target, { exact: true }),
      root.getByText(target),
    ]);
    if (hit) return hit;
  }
  return visibleOnly(
    page,
    unionRoles(page, ACTION_ROLES, target, false).or(page.getByText(target, { exact: true })),
  ).first();
}

async function locateForUpload(page: Page, target: string): Promise<Locator> {
  const eq = target.indexOf("=");
  const kind = eq > 0 ? target.slice(0, eq) : "";
  const value = eq > 0 ? target.slice(eq + 1) : target;
  if (kind === "css") return page.locator(value).first();
  if (kind === "testid") return page.getByTestId(value).first();
  if (kind === "label") {
    return page.getByLabel(value.replace(/\s*\*\s*$/, ""), { exact: false }).first();
  }
  const clean = target.replace(/\s*\*\s*$/, "");
  const byLabel = page.getByLabel(clean, { exact: false });
  if ((await byLabel.count()) > 0) return byLabel.first();
  return locate(page, target, "fill");
}

const RECORDER_DISABLED_ERROR =
  "Recorder commands (step/still/--record/--video) are disabled in this driver mode";

export function createBrowserCore(opts: BrowserCoreOptions): BrowserCore {
  mkdirSync(opts.outDir, { recursive: true });
  const recorderDisabled = opts.enableRecorder === false;

  let browser: Browser | undefined;
  let chromiumLauncher: BrowserType | undefined = opts.chromium;
  const sessions = new Map<string, BrowserSession>();
  const sharedRecorders: Array<{ sessionName: string; recorder: Recorder }> = [];
  const finishedSharedManifests = new Map<Recorder, RecordedRunManifest>();
  const customManifests: Record<string, RecordedRunManifest> = {};
  let sharedStillCounter = 0;
  let sharedStepCounter = 0;
  let filmedRecorderCounter = 0;
  let shotCounter = 0;
  const nextStillIndex = () => ++sharedStillCounter;
  const nextStepIndex = () => ++sharedStepCounter;

  function writeUnifiedManifest(): void {
    if (finishedSharedManifests.size === 0) return;
    const ordered = sharedRecorders
      .map((entry) => finishedSharedManifests.get(entry.recorder))
      .filter((m): m is RecordedRunManifest => m !== undefined);
    if (ordered.length === 0) return;
    const primary = ordered.find((m) => m.steps.length > 0) ?? ordered[0];
    const webpVideo = ordered.find((m) => m.webpVideo)?.webpVideo;
    const unified: RecordedRunManifest = {
      viewport: primary.viewport,
      filmed: ordered.some((m) => m.filmed),
      ...(webpVideo ? { webpVideo } : {}),
      steps: ordered.flatMap((m) => m.steps).sort((a, b) => a.index - b.index),
    };
    writeFileSync(join(opts.outDir, "steps.json"), JSON.stringify(unified, null, 2) + "\n");
  }

  async function finishOneRecorder(sessionName: string, rec: Recorder): Promise<void> {
    const manifest = await rec.finish();
    if (sharedRecorders.some((e) => e.recorder === rec)) {
      finishedSharedManifests.set(rec, manifest);
      writeUnifiedManifest();
    } else {
      customManifests[sessionName] = manifest;
    }
  }

  async function getBrowser(): Promise<Browser> {
    if (browser) return browser;
    chromiumLauncher ??= (await import("@playwright/test")).chromium;
    browser = await chromiumLauncher.launch();
    return browser;
  }

  function session(name: string): BrowserSession {
    if (!name) {
      throw new Error("Missing session name. Pass one first: open <session> --app checkout");
    }
    const s = sessions.get(name);
    if (!s) {
      throw new Error(`No session "${name}". Open one first: open ${name} --app checkout`);
    }
    return s;
  }

  async function ensureRecorder(
    s: BrowserSession,
    recOpts?: { filmed?: boolean; outDir?: string },
  ): Promise<Recorder> {
    if (recorderDisabled) {
      throw new Error(RECORDER_DISABLED_ERROR);
    }
    if (s.recorder) return s.recorder;
    const b = await getBrowser();
    const filmed = recOpts?.filmed ?? !!opts.recordVideo;
    const recOutDir = recOpts?.outDir ?? opts.outDir;
    const isSharedOutDir = recOutDir === opts.outDir;
    let videoFileName = "video.webm";
    if (isSharedOutDir && filmed) {
      const idx = ++filmedRecorderCounter;
      const safeSession = s.name.replace(/[^a-zA-Z0-9_-]+/g, "-") || "session";
      videoFileName = idx === 1 ? "video.webm" : `video-${safeSession}-${idx}.webm`;
    }
    s.recorder = await Recorder.start(s.page, b, {
      outDir: recOutDir,
      filmed,
      mobile: s.mobile,
      ...(isSharedOutDir
        ? {
            nextStillIndex,
            nextStepIndex,
            videoFileName,
            writeManifest: false,
          }
        : {}),
    });
    if (isSharedOutDir) {
      sharedRecorders.push({ sessionName: s.name, recorder: s.recorder });
    }
    return s.recorder;
  }

  function nextShotPath(suffix: string): string {
    return join(opts.outDir, `${String(++shotCounter).padStart(2, "0")}-${suffix}`);
  }

  async function look(name: string, label = "look", full = false): Promise<string> {
    const s = session(name);
    await s.page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await s.page.waitForTimeout(600);
    const safeLabel = label.replace(/[^\w-]+/g, "_") || "look";
    const file = nextShotPath(`${name}-${safeLabel}.png`);
    await s.page.screenshot({ path: file, fullPage: full });
    const outline = (
      await s.page
        .locator("body")
        .ariaSnapshot()
        .catch(() => "(no outline)")
    )
      .split("\n")
      .slice(0, 140)
      .join("\n");
    const problems = s.problems.splice(0);
    return [
      `url: ${s.page.url()}`,
      `screenshot: ${file}`,
      problems.length
        ? `CLIENT ERRORS since last look:\n  ${problems.join("\n  ")}`
        : "client errors since last look: none",
      "outline:",
      outline,
    ].join("\n");
  }

  async function openSession(
    name: string,
    openOpts: {
      app: string;
      kiosk: boolean;
      mobile: boolean;
      record: boolean;
      video: boolean;
      terminal: boolean;
    },
  ): Promise<string> {
    if (!name) throw new Error("open: pass a session name (`open <session> [--app checkout]`)");
    if (recorderDisabled && (openOpts.record || openOpts.video)) {
      throw new Error(RECORDER_DISABLED_ERROR);
    }
    const existing = sessions.get(name);
    if (existing) {
      if (existing.recorder) {
        await finishOneRecorder(name, existing.recorder);
      }
      await existing.context.close().catch(() => undefined);
      sessions.delete(name);
    }

    const baseUrl = opts.appUrls[openOpts.app];
    if (!baseUrl) {
      throw new Error(
        `Unknown app "${openOpts.app}". Available apps: ${Object.keys(opts.appUrls).join(", ")}`,
      );
    }

    const shouldRecord =
      !recorderDisabled &&
      !!(opts.enableRecorder || opts.recordVideo || openOpts.record || openOpts.video);
    const filmed = !recorderDisabled && !!(opts.recordVideo || openOpts.video);

    const b = await getBrowser();
    const context = await b.newContext({
      baseURL: baseUrl,
      ignoreHTTPSErrors:
        opts.ignoreHTTPSErrors ?? /^https:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(baseUrl),
      locale: "de-CH",
      timezoneId: "Europe/Zurich",
      viewport: openOpts.mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
      ...(shouldRecord ? { deviceScaleFactor: 2 } : {}),
      isMobile: openOpts.mobile,
      hasTouch: openOpts.mobile,
    });
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" && !/Failed to load resource|net::ERR_|favicon/i.test(m.text())) {
        problems.push(`console.error: ${m.text().slice(0, 300)}`);
      }
    });

    if (openOpts.kiosk) {
      const bearer = opts.kioskBearer ? await opts.kioskBearer() : null;
      await page.addInitScript({
        content: kioskBridgeScript({
          bearer,
          enableTerminal: !!(opts.enableKioskTerminal || openOpts.terminal),
        }),
      });
    }

    const s: BrowserSession = {
      name,
      app: openOpts.app,
      baseUrl,
      context,
      page,
      problems,
      kiosk: openOpts.kiosk,
      mobile: openOpts.mobile,
    };

    if (shouldRecord) {
      await ensureRecorder(s, { filmed });
    }

    if (opts.onSessionCreated) {
      await opts.onSessionCreated(s);
    }

    sessions.set(name, s);
    return (
      `session "${name}" → ${baseUrl}` +
      `${openOpts.kiosk ? " (kiosk bridge installed)" : ""}` +
      `${openOpts.mobile ? " (mobile viewport)" : ""}`
    );
  }

  async function handle(
    cmd: string,
    args: string[],
    flags: Record<string, string | boolean>,
  ): Promise<string> {
    switch (cmd) {
      case "batch": {
        const steps = args.map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
        if (!steps.length) {
          throw new Error(
            'batch: pass step strings (`batch "fill s Vorname Anna" "click s Weiter"`) or lines on stdin',
          );
        }
        const out: string[] = [];
        for (let i = 0; i < steps.length; i++) {
          const raw = steps[i];
          const parsed = parseStepTokens(tokenizeStep(raw));
          if (["start", "stop", "batch"].includes(parsed.cmd)) {
            throw new Error(`batch step ${i + 1}: "${parsed.cmd}" cannot run inside batch`);
          }
          try {
            const res = await handle(parsed.cmd, parsed.args, parsed.flags);
            out.push(`--- [${i + 1}/${steps.length}] ${raw} ---\n${res}`);
          } catch (err) {
            const shortErr = (err as Error).message?.split("\n").slice(0, 6).join("\n");
            const prefix = out.length ? `${out.join("\n\n")}\n\n` : "";
            throw new BatchStepError(
              `${prefix}--- [${i + 1}/${steps.length}] ${raw} FAILED ---\nERROR: ${shortErr}`,
            );
          }
        }
        return out.join("\n\n");
      }

      case "open":
        return openSession(args[0], {
          app: String(flags.app ?? args[1] ?? "checkout"),
          kiosk: !!flags.kiosk,
          mobile: !!flags.mobile,
          record: flags.record === true,
          video: flags.video === true,
          terminal: flags.terminal === true,
        });

      case "close": {
        const s = session(args[0]);
        if (s.recorder) {
          await finishOneRecorder(s.name, s.recorder);
        }
        await s.context.close();
        sessions.delete(args[0]);
        return "closed";
      }

      case "goto": {
        const s = session(args[0]);
        const dest = kioskPath(s.kiosk, args[1]);
        if (s.recorder) {
          await s.recorder.withAction(() => s.page.goto(dest));
        } else {
          await s.page.goto(dest);
        }
        return look(args[0], String(flags.as ?? "goto"));
      }

      case "click": {
        const s = session(args[0]);
        const timeout = Number(flags.timeout ?? 15_000);
        if (s.recorder) {
          await s.recorder.withAction(async () => {
            const loc = await locate(s.page, args[1], "action");
            await loc.scrollIntoViewIfNeeded({ timeout }).catch(() => undefined);
            const box = await loc.boundingBox().catch(() => null);
            if (box) {
              s.recorder!.recordTap(box.x + box.width / 2, box.y + box.height / 2);
              await s.recorder!.pause(450);
            }
            await loc.click({ timeout });
          });
        } else {
          await (await locate(s.page, args[1], "action")).click({ timeout });
        }
        return look(args[0], String(flags.as ?? "click"));
      }

      case "fill": {
        const s = session(args[0]);
        const timeout = Number(flags.timeout ?? 15_000);
        if (s.recorder) {
          await s.recorder.withAction(
            async () => {
              const loc = await locate(s.page, args[1], "fill");
              await loc.fill(args[2] ?? "", { timeout });
            },
            { postPauseMs: 350 },
          );
        } else {
          await (await locate(s.page, args[1], "fill")).fill(args[2] ?? "", { timeout });
        }
        return "filled";
      }

      case "press": {
        const s = session(args[0]);
        if (s.recorder) {
          await s.recorder.withAction(() => s.page.keyboard.press(args[1]));
        } else {
          await s.page.keyboard.press(args[1]);
        }
        return look(args[0], String(flags.as ?? "press"));
      }

      case "hover": {
        const s = session(args[0]);
        const timeout = Number(flags.timeout ?? 15_000);
        const runHover = async () => {
          const loc = await locate(s.page, args[1], "action");
          // `force: true` moves the real cursor to the control's midpoint even when
          // a disabled button has `pointer-events: none` inside a Radix TooltipTrigger.
          await loc.hover({ force: true, timeout });
          await s.page.waitForTimeout(450);
        };
        if (s.recorder) {
          await s.recorder.withAction(runHover, { postPauseMs: 600 });
        } else {
          await runHover();
        }
        return look(args[0], String(flags.as ?? "hover"));
      }

      case "upload": {
        const s = session(args[0]);
        const filePath = args[2];
        if (!filePath) {
          throw new Error("upload: usage `upload <session> <target> <filePath>`");
        }
        const timeout = Number(flags.timeout ?? 15_000);
        const runUpload = async () => {
          const loc = await locateForUpload(s.page, args[1]);
          await loc.setInputFiles(filePath, { timeout });
        };
        if (s.recorder) {
          await s.recorder.withAction(runUpload);
        } else {
          await runUpload();
        }
        return look(args[0], String(flags.as ?? "upload"));
      }

      case "wait": {
        const s = session(args[0]);
        const ms = Math.min(Number(args[1] ?? 1000), 15_000);
        if (s.recorder && flags.speed) {
          await s.recorder.withAction(() => s.page.waitForTimeout(ms), {
            speed: Number(flags.speed),
            postPauseMs: 0,
          });
        } else {
          await s.page.waitForTimeout(ms);
        }
        return look(args[0], String(flags.as ?? "wait"));
      }

      case "waitfor": {
        const s = session(args[0]);
        const timeout = Number(flags.timeout ?? 30_000);
        const runWaitFor = async () => {
          await (await locate(s.page, args[1], "any")).waitFor({ state: "visible", timeout });
        };
        if (s.recorder) {
          await s.recorder.withAction(runWaitFor, { postPauseMs: 600 });
        } else {
          await runWaitFor();
        }
        return look(args[0], String(flags.as ?? "waitfor"));
      }

      case "look":
        return look(args[0], String(flags.as ?? "look"), !!flags.full);

      case "step": {
        if (recorderDisabled) {
          throw new Error(RECORDER_DISABLED_ERROR);
        }
        const s = session(args[0]);
        const caption = args.slice(1).join(" ").trim();
        if (!caption) {
          throw new Error('step: pass a caption (`step <session> "<caption>" [--prs 926,927]`)');
        }
        const prs = parsePrNumbers(flags.prs);
        const rec = await ensureRecorder(s);
        const recorded = rec.startStep(caption, { prs });
        await opts.onStep?.(s, recorded);
        const prSuffix = recorded.prs?.length
          ? ` (${recorded.prs.map((n) => `#${n}`).join(", ")})`
          : "";
        return `step ${recorded.index}: ${recorded.caption}${prSuffix}`;
      }

      case "still": {
        if (recorderDisabled) {
          throw new Error(RECORDER_DISABLED_ERROR);
        }
        const s = session(args[0]);
        const rec = await ensureRecorder(s);
        const saved = await rec.shootStill(args[1], { scrolled: !!flags.scrolled });
        await opts.onStill?.(s, saved, flags);
        return saved.join("\n");
      }

      default: {
        if (opts.onCustomCommand) {
          const custom = await opts.onCustomCommand(cmd, args, flags);
          if (custom !== undefined) return custom;
        }
        throw new Error(`unknown command "${cmd}"`);
      }
    }
  }

  async function finishRecorders(): Promise<Record<string, RecordedRunManifest>> {
    for (const [name, s] of sessions) {
      if (s.recorder) {
        await finishOneRecorder(name, s.recorder);
      }
    }
    for (const { recorder } of sharedRecorders) {
      if (!finishedSharedManifests.has(recorder)) {
        finishedSharedManifests.set(recorder, await recorder.finish());
      }
    }
    writeUnifiedManifest();

    const bySession: Record<string, RecordedRunManifest> = { ...customManifests };
    for (const { sessionName, recorder } of sharedRecorders) {
      const m = finishedSharedManifests.get(recorder);
      if (!m) continue;
      const prev = bySession[sessionName];
      if (!prev) {
        bySession[sessionName] = {
          viewport: m.viewport,
          filmed: m.filmed,
          ...(m.webpVideo ? { webpVideo: m.webpVideo } : {}),
          steps: [...m.steps],
        };
      } else {
        const mergedWebp = prev.webpVideo ?? m.webpVideo;
        bySession[sessionName] = {
          viewport: m.viewport,
          filmed: prev.filmed || m.filmed,
          ...(mergedWebp ? { webpVideo: mergedWebp } : {}),
          steps: [...prev.steps, ...m.steps].sort((a, b) => a.index - b.index),
        };
      }
    }
    return bySession;
  }

  async function close(): Promise<void> {
    await finishRecorders().catch(() => undefined);
    for (const s of sessions.values()) {
      await s.context.close().catch(() => undefined);
    }
    sessions.clear();
    await browser?.close().catch(() => undefined);
    browser = undefined;
  }

  return {
    sessions,
    outDir: opts.outDir,
    getBrowser,
    session,
    ensureRecorder,
    look,
    nextShotPath,
    handle,
    finishRecorders,
    close,
  };
}
