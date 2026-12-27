// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Publishes review screenshots, PDF/mail renders, and walkthrough `.webm`
// videos so they render in issue comments and PR `## Walkthrough` sections.
// Uploads files into one commit on the orphan branch `workqueue-media`
// (never merged, never part of a PR diff) and links them via
// raw.githubusercontent.com pinned to that commit SHA.
// The repo is public: only ever upload emulator captures, never staging/prod.
//
// Usage:
//   npx tsx scripts/wq-media.ts <issue-or-slug> <capture-dir> [--title "…"]
//   npx tsx scripts/wq-media.ts <capture-dir> [--title "…"]
//
// Supports two directory layouts:
//   1. `<phase>/<project>/<name>.png` (legacy `/design-session` & `wq-capture`)
//   2. `.verify/<name>` walkthrough directories (`after/steps.json` +
//      `after/stills/*.png` + optional `before/` + optional `.webm` videos/clips
//      + `assets/*.png` PDF/mail renders, or single-run `steps.json` at root).

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeRunManifest, pairSteps } from "./verify/render-html.ts";
import type { RecordedRunManifest, RecordedStep } from "./verify/types.ts";

const REPO = "werkstattwaedi/machine-auth";
const BRANCH = "workqueue-media";
const API = "https://api.github.com";

export type Phase = "before" | "after";

/** One captured image in the `<phase>/<project>/<name>.png` layout. */
export interface Capture {
  phase: Phase;
  project: string;
  name: string;
  /** Path relative to the capture dir, with forward slashes. */
  rel: string;
}

export interface VerifyMediaFile {
  /** Path relative to the capture dir, with forward slashes. */
  rel: string;
  /** Absolute local filesystem path. */
  local: string;
}

export interface VerifyMediaBundle {
  afterPrefix: string;
  beforePrefix: string | null;
  after: RecordedRunManifest;
  before: RecordedRunManifest | null;
  afterFullVideo: string | null;
  beforeFullVideo: string | null;
  files: VerifyMediaFile[];
}

const PROJECT_LABELS: Record<string, string> = {
  desktop: "Desktop",
  mobile: "Mobil",
};

const RESERVED_VERIFY_SUBDIRS = new Set(["stills", "clips", "assets"]);
const FORBIDDEN_PUBLIC_PATH_RE = /(?:^|\/)(?:machine-auth-operations|smoke|\.agent)(?:\/|$)/;

/**
 * Ensures `dir` is a local emulator capture directory and never a staging/prod
 * smoke or `machine-auth-operations` directory before uploading to the public
 * `workqueue-media` branch.
 */
export function assertEmulatorOnlyDir(dir: string): void {
  const rawResolved = path.resolve(dir).replace(/\\/g, "/");
  const real = realpathSync(dir).replace(/\\/g, "/");

  for (const candidatePath of [rawResolved, real]) {
    if (FORBIDDEN_PUBLIC_PATH_RE.test(candidatePath)) {
      throw new Error(
        `Refusing to publish non-emulator directory "${dir}" (resolved "${real}") to public repository: paths inside machine-auth-operations, /smoke/, or /.agent/ are forbidden`,
      );
    }
  }

  for (const sub of ["", "after", "before"]) {
    const driverPath = sub ? path.join(real, sub, "driver.json") : path.join(real, "driver.json");
    if (!existsSync(driverPath)) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(driverPath, "utf-8")) as Record<string, unknown>;
    } catch {
      throw new Error(
        `Refusing to publish directory "${dir}": could not parse ${driverPath}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `Refusing to publish directory "${dir}": invalid driver metadata in ${driverPath}`,
      );
    }
    if ("runId" in parsed && parsed.runId !== undefined && parsed.runId !== null) {
      throw new Error(
        `Refusing to publish staging smoke directory "${dir}": ${driverPath} contains staging smoke "runId"`,
      );
    }
    if (typeof parsed.portBlock !== "string" || !parsed.portBlock.trim()) {
      throw new Error(
        `Refusing to publish directory "${dir}": ${driverPath} lacks emulator "portBlock"`,
      );
    }
  }
}

export function isVerifyLayout(dir: string): boolean {
  return (
    existsSync(path.join(dir, "after", "steps.json")) ||
    existsSync(path.join(dir, "steps.json")) ||
    existsSync(path.join(dir, "after", "stills")) ||
    existsSync(path.join(dir, "stills"))
  );
}

/** Lists the PNGs of a `<phase>/<project>/<name>.png` capture dir. */
export function listCaptures(dir: string): Capture[] {
  assertEmulatorOnlyDir(dir);
  if (isVerifyLayout(dir)) return [];
  const out: Capture[] = [];
  for (const phase of ["before", "after"] as const) {
    const phaseDir = path.join(dir, phase);
    if (!existsSync(phaseDir)) continue;
    for (const project of readdirSync(phaseDir)) {
      if (RESERVED_VERIFY_SUBDIRS.has(project)) continue;
      const projectDir = path.join(phaseDir, project);
      if (!statSync(projectDir).isDirectory()) continue;
      for (const file of readdirSync(projectDir)) {
        if (!file.endsWith(".png")) continue;
        out.push({
          phase,
          project,
          name: file.slice(0, -".png".length),
          rel: `${phase}/${project}/${file}`,
        });
      }
    }
  }
  return out;
}

function collectVersionFiles(
  rootDir: string,
  subPrefix: string,
  manifest: RecordedRunManifest,
): { files: Map<string, string>; fullVideo: string | null } {
  const versionDir = subPrefix ? path.join(rootDir, subPrefix) : rootDir;
  const toRel = (innerRel: string) =>
    (subPrefix ? `${subPrefix}/${innerRel}` : innerRel).replace(/\\/g, "/");
  const files = new Map<string, string>();

  const addIfExists = (innerRel: string): string | null => {
    const cleanInner = innerRel.replace(/\\/g, "/");
    const abs = path.join(versionDir, cleanInner);
    if (!existsSync(abs) || !statSync(abs).isFile()) return null;
    const rel = toRel(cleanInner);
    files.set(rel, abs);
    return rel;
  };

  let fullVideo: string | null = null;
  if (manifest.filmed) {
    fullVideo = addIfExists("video.webm");
  } else if (existsSync(path.join(versionDir, "video.webm"))) {
    fullVideo = addIfExists("video.webm");
  }

  for (const step of manifest.steps) {
    if (step.clip) addIfExists(step.clip);
    for (const st of step.stills) addIfExists(st);
    for (const d of step.deliverables ?? []) {
      for (const pf of d.pdfPageFiles) addIfExists(pf);
      if (d.mail?.imageFile) addIfExists(d.mail.imageFile);
    }
  }

  // Also sweep `stills/`, `clips/`, and `assets/` for `.png`/`.webm` files on disk
  // in case stills were captured without a `steps.json` entry.
  for (const folder of ["stills", "clips", "assets"]) {
    const absFolder = path.join(versionDir, folder);
    if (!existsSync(absFolder) || !statSync(absFolder).isDirectory()) continue;
    for (const entry of readdirSync(absFolder).sort()) {
      if (entry.endsWith(".png") || entry.endsWith(".webm")) {
        addIfExists(`${folder}/${entry}`);
      }
    }
  }

  return { files, fullVideo };
}

function loadVersionManifest(versionDir: string): RecordedRunManifest {
  const stepsPath = path.join(versionDir, "steps.json");
  if (existsSync(stepsPath)) {
    return normalizeRunManifest(JSON.parse(readFileSync(stepsPath, "utf-8")));
  }
  // Synthesize a single step from `stills/*.png` if `steps.json` wasn't written.
  const stillsDir = path.join(versionDir, "stills");
  const stills = existsSync(stillsDir)
    ? readdirSync(stillsDir)
        .filter((f) => f.endsWith(".png"))
        .sort()
        .map((f) => `stills/${f}`)
    : [];
  const filmed = existsSync(path.join(versionDir, "video.webm"));
  return {
    viewport: { width: 1280, height: 800, mobile: false },
    filmed,
    steps: stills.length > 0 ? [{ index: 1, caption: "Captured screens", stills }] : [],
  };
}

/** Lists walkthrough/verify media (`steps.json` + `.png` stills/deliverables + `.webm` videos). */
export function listVerifyMedia(dir: string): VerifyMediaBundle | null {
  assertEmulatorOnlyDir(dir);
  if (!isVerifyLayout(dir)) return null;

  const hasAfterSub =
    existsSync(path.join(dir, "after", "steps.json")) ||
    existsSync(path.join(dir, "after", "stills"));
  const afterPrefix = hasAfterSub ? "after" : "";
  const afterDir = hasAfterSub ? path.join(dir, "after") : dir;
  const after = loadVersionManifest(afterDir);
  const afterCollected = collectVersionFiles(dir, afterPrefix, after);

  const hasBeforeSub =
    hasAfterSub &&
    (existsSync(path.join(dir, "before", "steps.json")) ||
      existsSync(path.join(dir, "before", "stills")));
  const beforePrefix = hasBeforeSub ? "before" : null;
  const before = hasBeforeSub ? loadVersionManifest(path.join(dir, "before")) : null;
  const beforeCollected =
    before && beforePrefix !== null
      ? collectVersionFiles(dir, beforePrefix, before)
      : null;

  const allMap = new Map<string, string>();
  if (beforeCollected) {
    for (const [rel, local] of beforeCollected.files) allMap.set(rel, local);
  }
  for (const [rel, local] of afterCollected.files) allMap.set(rel, local);

  const files: VerifyMediaFile[] = [...allMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, local]) => ({ rel, local }));

  if (files.length === 0) return null;

  return {
    afterPrefix,
    beforePrefix,
    after,
    before,
    afterFullVideo: afterCollected.fullVideo,
    beforeFullVideo: beforeCollected?.fullVideo ?? null,
    files,
  };
}

/**
 * Renders a before/after table per viewport for `<phase>/<project>/<name>.png`.
 */
export function renderMarkdown(
  captures: Capture[],
  urlFor: (rel: string) => string,
  title = "Screenshots",
): string {
  const projects = [...new Set(captures.map((c) => c.project))].sort(
    (a, b) => projectOrder(a) - projectOrder(b) || a.localeCompare(b),
  );
  const width = (project: string) => (project === "mobile" ? 260 : 480);
  const lines = [`<!-- claude-workqueue-media -->`, `### ${title}`, ""];
  for (const project of projects) {
    const inProject = captures.filter((c) => c.project === project);
    const names = [...new Set(inProject.map((c) => c.name))].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true }),
    );
    const hasBefore = inProject.some((c) => c.phase === "before");
    const hasAfter = inProject.some((c) => c.phase === "after");
    const cell = (phase: Phase, name: string) => {
      const c = inProject.find((x) => x.phase === phase && x.name === name);
      return c ? `<img src="${urlFor(c.rel)}" width="${width(project)}">` : "—";
    };
    lines.push(`**${PROJECT_LABELS[project] ?? project}**`, "");
    const header = [
      "Screen",
      ...(hasBefore ? ["Vorher"] : []),
      ...(hasAfter ? ["Nachher"] : []),
    ];
    lines.push(
      `| ${header.join(" | ")} |`,
      `|${header.map(() => "---").join("|")}|`,
    );
    for (const name of names) {
      const row = [
        `\`${name}\``,
        ...(hasBefore ? [cell("before", name)] : []),
        ...(hasAfter ? [cell("after", name)] : []),
      ];
      lines.push(`| ${row.join(" | ")} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function renderStepCell(
  step: RecordedStep | undefined,
  prefix: string,
  fileSet: Set<string>,
  urlFor: (rel: string) => string,
  imgWidth: number,
): string {
  if (!step) return "—";
  const toRel = (inner: string) => (prefix ? `${prefix}/${inner}` : inner).replace(/\\/g, "/");
  const parts: string[] = [];

  if (step.clip) {
    const clipRel = toRel(step.clip);
    if (fileSet.has(clipRel)) {
      const u = urlFor(clipRel);
      parts.push(`[▶ Clip (.webm)](${u})<br><video src="${u}" controls muted playsinline width="${imgWidth}"></video>`);
    }
  }
  for (const st of step.stills) {
    const stRel = toRel(st);
    if (fileSet.has(stRel)) {
      parts.push(`<img src="${urlFor(stRel)}" width="${imgWidth}">`);
    }
  }
  for (const d of step.deliverables ?? []) {
    for (const pf of d.pdfPageFiles) {
      const pfRel = toRel(pf);
      if (fileSet.has(pfRel)) {
        parts.push(`<img src="${urlFor(pfRel)}" alt="${d.reference}" width="${imgWidth}">`);
      }
    }
    if (d.mail?.imageFile) {
      const mailRel = toRel(d.mail.imageFile);
      if (fileSet.has(mailRel)) {
        parts.push(`<img src="${urlFor(mailRel)}" alt="${d.mail.templateAlias}" width="${imgWidth}">`);
      }
    }
  }

  return parts.length > 0 ? parts.join("<br>") : "—";
}

/**
 * Renders Markdown for a `.verify/<name>` walkthrough directory (stills,
 * PDF/mail deliverables, and optional `.webm` full video + per-step clips).
 */
export function renderVerifyMarkdown(
  bundle: VerifyMediaBundle,
  urlFor: (rel: string) => string,
  title?: string,
): string {
  const imgWidth = bundle.after.viewport.mobile || bundle.after.viewport.width < 600 ? 260 : 480;
  const fileSet = new Set(bundle.files.map((f) => f.rel));
  const hasBefore = bundle.before !== null && bundle.beforePrefix !== null;

  const lines: string[] = ["<!-- claude-workqueue-media -->"];
  if (title) {
    lines.push(`### ${title}`, "");
  }

  if (bundle.beforeFullVideo || bundle.afterFullVideo) {
    if (bundle.beforeFullVideo && bundle.afterFullVideo) {
      const bUrl = urlFor(bundle.beforeFullVideo);
      const aUrl = urlFor(bundle.afterFullVideo);
      lines.push(
        "| Vorher (Video) | Nachher (Video) |",
        "|---|---|",
        `| [▶ Vorher (.webm)](${bUrl})<br><video src="${bUrl}" controls muted playsinline width="${imgWidth}"></video> | [▶ Nachher (.webm)](${aUrl})<br><video src="${aUrl}" controls muted playsinline width="${imgWidth}"></video> |`,
        "",
      );
    } else {
      const singleRel = (bundle.afterFullVideo ?? bundle.beforeFullVideo)!;
      const vUrl = urlFor(singleRel);
      lines.push(
        `[▶ Walkthrough Video (.webm)](${vUrl})`,
        "",
        `<video src="${vUrl}" controls muted playsinline width="${imgWidth}"></video>`,
        "",
      );
    }
  }

  const paired = pairSteps(bundle.before?.steps ?? [], bundle.after.steps);
  if (paired.length > 0) {
    const header = hasBefore
      ? ["Schritt", "Vorher", "Nachher"]
      : ["Schritt", "Ansicht"];
    lines.push(
      `| ${header.join(" | ")} |`,
      `|${header.map(() => "---").join("|")}|`,
    );
    for (const row of paired) {
      const safeCaption = row.caption
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|")
        .replace(/\r?\n/g, " ");
      const cells = [
        safeCaption,
        ...(hasBefore
          ? [renderStepCell(row.before, bundle.beforePrefix!, fileSet, urlFor, imgWidth)]
          : []),
        renderStepCell(row.after, bundle.afterPrefix, fileSet, urlFor, imgWidth),
      ];
      lines.push(`| ${cells.join(" | ")} |`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function projectOrder(project: string): number {
  const order = Object.keys(PROJECT_LABELS).indexOf(project);
  return order === -1 ? Number.MAX_SAFE_INTEGER : order;
}

// --- GitHub upload (git data API: blobs -> tree -> one commit) ---

async function gh<T>(
  token: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    throw new Error(`${method} ${url} -> ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function branchHead(token: string): Promise<string | null> {
  const res = await fetch(`${API}/repos/${REPO}/git/ref/heads/${BRANCH}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GET ref ${BRANCH} -> ${res.status}: ${await res.text()}`);
  }
  return ((await res.json()) as { object: { sha: string } }).object.sha;
}

/** Uploads `files` (repo path -> local file) as one commit; returns its sha. */
async function publish(
  token: string,
  files: Array<{ repoPath: string; local: string }>,
  message: string,
  captureDir?: string,
): Promise<string> {
  if (captureDir) {
    assertEmulatorOnlyDir(captureDir);
  }
  for (const f of files) {
    assertEmulatorOnlyDir(path.dirname(f.local));
  }
  const parent = await branchHead(token);
  const baseTree = parent
    ? (
        await gh<{ tree: { sha: string } }>(
          token,
          "GET",
          `/repos/${REPO}/git/commits/${parent}`,
        )
      ).tree.sha
    : undefined;

  const tree: Array<{ path: string; mode: string; type: string; sha: string }> = [];
  for (const f of files) {
    const blob = await gh<{ sha: string }>(
      token,
      "POST",
      `/repos/${REPO}/git/blobs`,
      {
        content: readFileSync(f.local).toString("base64"),
        encoding: "base64",
      },
    );
    tree.push({ path: f.repoPath, mode: "100644", type: "blob", sha: blob.sha });
  }
  if (!parent) {
    tree.push({
      path: "README.md",
      mode: "100644",
      type: "blob",
      sha: (
        await gh<{ sha: string }>(token, "POST", `/repos/${REPO}/git/blobs`, {
          content:
            "Review screenshots and walkthrough media posted by scripts/wq-media.ts. " +
            "Orphan branch: never merge, safe to prune old folders.\n",
          encoding: "utf-8",
        })
      ).sha,
    });
  }

  const newTree = await gh<{ sha: string }>(
    token,
    "POST",
    `/repos/${REPO}/git/trees`,
    {
      ...(baseTree ? { base_tree: baseTree } : {}),
      tree,
    },
  );
  const commit = await gh<{ sha: string }>(
    token,
    "POST",
    `/repos/${REPO}/git/commits`,
    {
      message,
      tree: newTree.sha,
      parents: parent ? [parent] : [],
    },
  );
  if (parent) {
    await gh(token, "PATCH", `/repos/${REPO}/git/refs/heads/${BRANCH}`, {
      sha: commit.sha,
    });
  } else {
    await gh(token, "POST", `/repos/${REPO}/git/refs`, {
      ref: `refs/heads/${BRANCH}`,
      sha: commit.sha,
    });
  }
  return commit.sha;
}

export function resolveGithubToken(opts?: {
  scriptPath?: string;
  env?: NodeJS.ProcessEnv;
  exec?: (cmd: string, args: string[]) => string;
}): string {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const scriptPath =
    opts?.scriptPath ?? path.join(root, ".claude/scripts/workqueue-gh-token.sh");
  const env = opts?.env ?? process.env;
  const exec =
    opts?.exec ??
    ((cmd: string, args: string[]) =>
      execFileSync(cmd, args, {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim());

  if (existsSync(scriptPath)) {
    try {
      const tok = exec(scriptPath, []).trim();
      if (tok) return tok;
    } catch {
      // Fall back to GH_TOKEN / GITHUB_TOKEN / gh auth token.
    }
  }

  const envTok = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (envTok) return envTok;

  try {
    const ghTok = exec("gh", ["auth", "token"]).trim();
    if (ghTok) return ghTok;
  } catch {
    // Ignore and throw descriptive error below.
  }

  throw new Error(
    "No GitHub token available: tried .claude/scripts/workqueue-gh-token.sh, GH_TOKEN/GITHUB_TOKEN, and `gh auth token`",
  );
}

async function main(argv: string[]): Promise<void> {
  const titleIdx = argv.indexOf("--title");
  const title = titleIdx >= 0 ? argv[titleIdx + 1] : undefined;
  const positional = argv.filter((_, i) => i !== titleIdx && i !== titleIdx + 1);

  let slug: string | undefined;
  let dir: string | undefined;
  if (positional.length === 1) {
    dir = positional[0];
    slug = path.basename(path.resolve(dir)).replace(/[^A-Za-z0-9._-]+/g, "-") || "walkthrough";
  } else {
    [slug, dir] = positional;
  }

  if (!slug || !/^[A-Za-z0-9._-]+$/.test(slug) || !dir) {
    console.error('usage: wq-media.ts <issue-or-slug> <capture-dir> [--title "…"]');
    process.exit(2);
  }

  assertEmulatorOnlyDir(dir);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const isNumericIssue = /^\d+$/.test(slug);
  const prefix = `${isNumericIssue ? `issue-${slug}` : `verify-${slug}`}/${stamp}`;
  const commitMsg = isNumericIssue
    ? `media: issue #${slug} review captures`
    : `media: ${slug} walkthrough captures`;

  const verifyBundle = listVerifyMedia(dir);
  if (verifyBundle) {
    const sha = await publish(
      resolveGithubToken(),
      verifyBundle.files.map((f) => ({
        repoPath: `${prefix}/${f.rel}`,
        local: f.local,
      })),
      commitMsg,
      dir,
    );
    const url = (rel: string) =>
      `https://raw.githubusercontent.com/${REPO}/${sha}/${prefix}/${rel}`;
    console.log(renderVerifyMarkdown(verifyBundle, url, title));
    return;
  }

  const captures = listCaptures(dir);
  if (captures.length === 0) {
    console.error(
      `no captures under ${dir} (expected before|after/<project>/<name>.png or .verify walkthrough layout with steps.json / stills/*.png)`,
    );
    process.exit(1);
  }

  const sha = await publish(
    resolveGithubToken(),
    captures.map((c) => ({
      repoPath: `${prefix}/${c.rel}`,
      local: path.join(dir, c.rel),
    })),
    commitMsg,
    dir,
  );
  const url = (rel: string) =>
    `https://raw.githubusercontent.com/${REPO}/${sha}/${prefix}/${rel}`;
  console.log(renderMarkdown(captures, url, title));
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
