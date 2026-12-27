// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Publishes review screenshots, PDF/mail renders, and walkthrough videos
// so they render inline in issue comments and PR `## Walkthrough` sections:
//   - Preferred (`--pr <N>`, `--comment-pr <N>`, `--comment-issue <N>` with
//     `gh 2.99+` user OAuth): uploads via `gh ... --attach` to GitHub
//     `user-attachments/assets/<uuid>`, which renders `.webm` as a native
//     inline `<video>` player on desktop and mobile and sizes `.png` stills
//     inside GFM comparison tables.
//   - Fallback (standalone Markdown or GitHub App `ghs_...` installation token
//     in headless `/workqueue`): uploads `.png`, animated `.webp`, and `.webm`
//     into one commit on the orphan `workqueue-media` branch and embeds
//     animated `.webp` via `<img>` (since GitHub strips `<video>` tags pointing
//     to `raw.githubusercontent.com`).
// The repo is public: only ever upload emulator captures, never staging/prod.
//
// Usage:
//   npx tsx scripts/wq-media.ts --pr <pr-number> <capture-dir> [--title "…"]
//   npx tsx scripts/wq-media.ts --comment-pr <pr-number> <capture-dir> [--title "…"]
//   npx tsx scripts/wq-media.ts --comment-issue <issue-number> <capture-dir> [--title "…"]
//   npx tsx scripts/wq-media.ts [<issue-or-slug>] <capture-dir> [--title "…"]
//
// Supports two directory layouts:
//   1. `<phase>/<project>/<name>.png` (legacy `/design-session` & `wq-capture`)
//   2. `.verify/<name>` walkthrough directories (`after/steps.json` +
//      `after/stills/*.png` + optional `before/` + optional `.webm` videos/clips
//      + `assets/*.png` PDF/mail renders, or single-run `steps.json` at root).

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
  afterFullWebp: string | null;
  beforeFullWebp: string | null;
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

/**
 * Ensures `filePath` is strictly contained within `allowedRootDir` (when given)
 * and resolves (following symlinks!) only to local emulator capture paths—never
 * `machine-auth-operations`, `/smoke/`, or `/.agent/`.
 */
export function assertEmulatorOnlyFile(filePath: string, allowedRootDir?: string): void {
  const rawResolved = path.resolve(filePath);
  if (allowedRootDir) {
    const resolvedRoot = path.resolve(allowedRootDir);
    if (!rawResolved.startsWith(resolvedRoot + path.sep)) {
      throw new Error(
        `Refusing path traversal outside capture directory "${allowedRootDir}": "${filePath}"`,
      );
    }
  }
  const realFile = realpathSync(rawResolved);
  for (const candidatePath of [rawResolved.replace(/\\/g, "/"), realFile.replace(/\\/g, "/")]) {
    if (FORBIDDEN_PUBLIC_PATH_RE.test(candidatePath)) {
      throw new Error(
        `Refusing to publish non-emulator file "${filePath}" (resolved "${realFile}") to public repository: paths inside machine-auth-operations, /smoke/, or /.agent/ are forbidden`,
      );
    }
  }
  assertEmulatorOnlyDir(path.dirname(realFile));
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
): { files: Map<string, string>; fullWebp: string | null; fullVideo: string | null } {
  const versionDir = subPrefix ? path.join(rootDir, subPrefix) : rootDir;
  const resolvedVersionRoot = path.resolve(versionDir);
  const toRel = (innerRel: string) =>
    (subPrefix ? `${subPrefix}/${innerRel}` : innerRel).replace(/\\/g, "/");
  const files = new Map<string, string>();

  const addIfExists = (innerRel: string): string | null => {
    const cleanInner = innerRel.replace(/\\/g, "/");
    const abs = path.resolve(resolvedVersionRoot, cleanInner);
    if (!abs.startsWith(resolvedVersionRoot + path.sep)) {
      throw new Error(
        `Refusing path traversal in steps.json outside "${versionDir}": "${innerRel}"`,
      );
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) return null;
    assertEmulatorOnlyFile(abs, resolvedVersionRoot);
    const normalizedInner = path.relative(resolvedVersionRoot, abs).replace(/\\/g, "/");
    const rel = toRel(normalizedInner);
    files.set(rel, abs);
    return rel;
  };

  const fullWebp = addIfExists(manifest.webpVideo ?? "video.webp");
  const fullVideo = addIfExists("video.webm");

  for (const step of manifest.steps) {
    if (step.clip) {
      addIfExists(step.clip);
      addIfExists(step.clip.replace(/\.webm$/i, ".webp"));
    }
    if (step.webpClip) addIfExists(step.webpClip);
    for (const st of step.stills) addIfExists(st);
    for (const d of step.deliverables ?? []) {
      for (const pf of d.pdfPageFiles) addIfExists(pf);
      if (d.mail?.imageFile) addIfExists(d.mail.imageFile);
    }
  }

  // Also sweep `stills/`, `clips/`, and `assets/` for `.png`/`.webp`/`.webm` files on disk
  // in case stills or clips were captured without a `steps.json` entry.
  for (const folder of ["stills", "clips", "assets"]) {
    const absFolder = path.join(versionDir, folder);
    if (!existsSync(absFolder) || !statSync(absFolder).isDirectory()) continue;
    for (const entry of readdirSync(absFolder).sort()) {
      if (entry.endsWith(".png") || entry.endsWith(".webp") || entry.endsWith(".webm")) {
        addIfExists(`${folder}/${entry}`);
      }
    }
  }

  return { files, fullWebp, fullVideo };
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
    afterFullWebp: afterCollected.fullWebp,
    beforeFullWebp: beforeCollected?.fullWebp ?? null,
    afterFullVideo: afterCollected.fullVideo,
    beforeFullVideo: beforeCollected?.fullVideo ?? null,
    files,
  };
}

const MEDIA_START_MARKER = "<!-- claude-workqueue-media -->";
const MEDIA_END_MARKER = "<!-- /claude-workqueue-media -->";
const USER_ATTACHMENT_URL_RE = /^https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+$/i;

export function isUserAttachmentUrl(url: string): boolean {
  return USER_ATTACHMENT_URL_RE.test(url.trim());
}

/**
 * Replaces an existing `<!-- claude-workqueue-media --> ... <!-- /claude-workqueue-media -->`
 * block in `existingBody`, or inserts `mediaMarkdown` at the end of `## Walkthrough`
 * (before the next `## ` heading) when present, otherwise appends to `existingBody`.
 */
export function spliceMediaIntoBody(existingBody: string, mediaMarkdown: string): string {
  const trimmedMedia = mediaMarkdown.trim();
  const startIdx = existingBody.indexOf(MEDIA_START_MARKER);
  if (startIdx >= 0) {
    const endIdx = existingBody.indexOf(MEDIA_END_MARKER, startIdx);
    if (endIdx >= 0) {
      const before = existingBody.slice(0, startIdx).trimEnd();
      const after = existingBody.slice(endIdx + MEDIA_END_MARKER.length).trimStart();
      return [before, trimmedMedia, after].filter(Boolean).join("\n\n") + "\n";
    }
  }

  const lines = existingBody.split(/\r?\n/);
  const wtStart = lines.findIndex((l) => /^##\s+walkthrough\s*$/i.test(l));
  if (wtStart >= 0) {
    let wtEnd = lines.length;
    for (let i = wtStart + 1; i < lines.length; i++) {
      if (/^##?\s/.test(lines[i]) || /^\s*deploy:\s/i.test(lines[i])) {
        wtEnd = i;
        break;
      }
    }
    const prefix = lines.slice(0, wtEnd).join("\n").trimEnd();
    const suffix = lines.slice(wtEnd).join("\n").trimStart();
    return [prefix, trimmedMedia, suffix].filter(Boolean).join("\n\n") + "\n";
  }

  const cleanExisting = existingBody.trimEnd();
  return cleanExisting ? `${cleanExisting}\n\n${trimmedMedia}\n` : `${trimmedMedia}\n`;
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
  const lines = [MEDIA_START_MARKER, `### ${title}`, ""];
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
  lines.push(MEDIA_END_MARKER);
  return lines.join("\n");
}

function escapeTableAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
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
  const stillParts: string[] = [];

  for (const st of step.stills) {
    const stRel = toRel(st);
    if (fileSet.has(stRel)) {
      stillParts.push(`<img src="${urlFor(stRel)}" width="${imgWidth}">`);
    }
  }
  for (const d of step.deliverables ?? []) {
    for (const pf of d.pdfPageFiles) {
      const pfRel = toRel(pf);
      if (fileSet.has(pfRel)) {
        stillParts.push(
          `<img src="${urlFor(pfRel)}" alt="${escapeTableAttr(d.reference)}" width="${imgWidth}">`,
        );
      }
    }
    if (d.mail?.imageFile) {
      const mailRel = toRel(d.mail.imageFile);
      if (fileSet.has(mailRel)) {
        stillParts.push(
          `<img src="${urlFor(mailRel)}" alt="${escapeTableAttr(d.mail.templateAlias)}" width="${imgWidth}">`,
        );
      }
    }
  }

  const candidateWebpInner =
    step.webpClip ?? (step.clip ? step.clip.replace(/\.webm$/i, ".webp") : undefined);
  const webpRel = candidateWebpInner ? toRel(candidateWebpInner) : null;
  const hasWebpClip = Boolean(webpRel && fileSet.has(webpRel));
  const webmRel = step.clip ? toRel(step.clip) : null;
  const hasWebmClip = Boolean(webmRel && fileSet.has(webmRel));

  const parts: string[] = [];
  if (stillParts.length === 0 && hasWebpClip && webpRel) {
    // No static still in this step: play the step's animated WebP inline via <img>.
    parts.push(`<img src="${urlFor(webpRel)}" width="${imgWidth}">`);
    if (hasWebmClip && webmRel) {
      parts.push(`[WebM](${urlFor(webmRel)})`);
    }
  } else {
    // Keep the step row static & readable with crisp 2x stills while offering
    // one-tap clip links right next to the picture (GitHub strips <video> tags
    // pointing to raw.githubusercontent.com).
    const clipLinks: string[] = [];
    if (hasWebpClip && webpRel) clipLinks.push(`[▶ Clip (.webp)](${urlFor(webpRel)})`);
    if (hasWebmClip && webmRel) {
      clipLinks.push(
        hasWebpClip ? `[WebM](${urlFor(webmRel)})` : `[▶ Clip (.webm)](${urlFor(webmRel)})`,
      );
    }
    if (clipLinks.length > 0) parts.push(clipLinks.join(" · "));
    parts.push(...stillParts);
  }

  return parts.length > 0 ? parts.join("<br>") : "—";
}

function renderFullFlowMediaCell(
  webpRel: string | null,
  webmRel: string | null,
  label: string,
  urlFor: (rel: string) => string,
  imgWidth: number,
): string {
  if (webpRel) {
    const img = `<img src="${urlFor(webpRel)}" alt="${escapeTableAttr(label)}" width="${imgWidth}">`;
    return webmRel ? `${img}<br>[WebM-Video](${urlFor(webmRel)})` : img;
  }
  if (webmRel) {
    return `[▶ ${escapeTableAttr(label)} (.webm)](${urlFor(webmRel)})`;
  }
  return "—";
}

/**
 * Renders Markdown for a `.verify/<name>` walkthrough directory:
 *   - When `urlFor(video.webm)` returns a GitHub `user-attachments` URL (from
 *     `gh --attach`), emits bare `https://github.com/user-attachments/assets/<uuid>`
 *     lines, which GitHub renders as native `<details open><video controls muted>`
 *     players on both desktop and mobile.
 *   - When `urlFor(...)` returns `raw.githubusercontent.com` (`workqueue-media`
 *     fallback), embeds animated `video.webp` via `<img>` (proxied through Camo
 *     as `image/webp`) + `[WebM-Video](...)` links, never `<video>` tags (which
 *     GitHub strips on `raw.githubusercontent.com`).
 */
export function renderVerifyMarkdown(
  bundle: VerifyMediaBundle,
  urlFor: (rel: string) => string,
  title?: string,
): string {
  const imgWidth = bundle.after.viewport.mobile || bundle.after.viewport.width < 600 ? 260 : 480;
  const fileSet = new Set(bundle.files.map((f) => f.rel));
  const hasBefore = bundle.before !== null && bundle.beforePrefix !== null;

  const lines: string[] = [MEDIA_START_MARKER];
  if (title) {
    lines.push(`### ${title}`, "");
  }

  const beforeWebmUrl =
    bundle.beforeFullVideo && fileSet.has(bundle.beforeFullVideo)
      ? urlFor(bundle.beforeFullVideo)
      : null;
  const afterWebmUrl =
    bundle.afterFullVideo && fileSet.has(bundle.afterFullVideo)
      ? urlFor(bundle.afterFullVideo)
      : null;
  const usesNativeVideoPlayer = Boolean(
    (beforeWebmUrl && isUserAttachmentUrl(beforeWebmUrl)) ||
      (afterWebmUrl && isUserAttachmentUrl(afterWebmUrl)),
  );

  const hasBeforeFlow = Boolean(bundle.beforeFullWebp || bundle.beforeFullVideo);
  const hasAfterFlow = Boolean(bundle.afterFullWebp || bundle.afterFullVideo);
  if (usesNativeVideoPlayer) {
    // GitHub only turns `https://github.com/user-attachments/assets/<uuid>` into
    // a native `<video controls>` player when placed on its own paragraph line.
    if (beforeWebmUrl && afterWebmUrl) {
      lines.push(
        "**Vorher (Video)**",
        "",
        beforeWebmUrl,
        "",
        "**Nachher (Video)**",
        "",
        afterWebmUrl,
        "",
      );
    } else if (afterWebmUrl ?? beforeWebmUrl) {
      if (hasBefore) {
        lines.push(afterWebmUrl ? "**Nachher (Video)**" : "**Vorher (Video)**", "");
      }
      lines.push((afterWebmUrl ?? beforeWebmUrl)!, "");
    }
  } else if (hasBeforeFlow || hasAfterFlow) {
    if (hasBefore && hasBeforeFlow && hasAfterFlow) {
      const beforeCell = renderFullFlowMediaCell(
        bundle.beforeFullWebp && fileSet.has(bundle.beforeFullWebp) ? bundle.beforeFullWebp : null,
        bundle.beforeFullVideo && fileSet.has(bundle.beforeFullVideo)
          ? bundle.beforeFullVideo
          : null,
        "Vorher Walkthrough",
        urlFor,
        imgWidth,
      );
      const afterCell = renderFullFlowMediaCell(
        bundle.afterFullWebp && fileSet.has(bundle.afterFullWebp) ? bundle.afterFullWebp : null,
        bundle.afterFullVideo && fileSet.has(bundle.afterFullVideo) ? bundle.afterFullVideo : null,
        "Nachher Walkthrough",
        urlFor,
        imgWidth,
      );
      lines.push(
        "| Vorher (Ablauf) | Nachher (Ablauf) |",
        "|---|---|",
        `| ${beforeCell} | ${afterCell} |`,
        "",
      );
    } else {
      const singleWebp = [bundle.afterFullWebp, bundle.beforeFullWebp].find(
        (r): r is string => Boolean(r && fileSet.has(r)),
      );
      const singleWebm = [bundle.afterFullVideo, bundle.beforeFullVideo].find(
        (r): r is string => Boolean(r && fileSet.has(r)),
      );
      if (singleWebp) {
        lines.push(`<img src="${urlFor(singleWebp)}" alt="Walkthrough" width="${imgWidth}">`, "");
        if (singleWebm) {
          lines.push(`[WebM-Video](${urlFor(singleWebm)})`, "");
        }
      } else if (singleWebm) {
        lines.push(`[▶ Walkthrough Video (.webm)](${urlFor(singleWebm)})`, "");
      }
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

  lines.push(MEDIA_END_MARKER);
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
    assertEmulatorOnlyFile(f.local);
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

/**
 * Filters out redundant `.webp` duplicates when uploading via `gh --attach`:
 * GitHub `user-attachments` renders `.webm` natively in `<video controls>`, so
 * we only need `.webp` for a step that captured no static `.png` still.
 */
export function selectFilesForGhAttach(bundle: VerifyMediaBundle): VerifyMediaFile[] {
  const fileSet = new Set(bundle.files.map((f) => f.rel));
  const neededWebps = new Set<string>();

  const checkManifest = (prefix: string | null, manifest: RecordedRunManifest | null) => {
    if (!manifest || prefix === null) return;
    const toRel = (inner: string) => (prefix ? `${prefix}/${inner}` : inner).replace(/\\/g, "/");
    const fullWebm = toRel("video.webm");
    const fullWebp = toRel(manifest.webpVideo ?? "video.webp");
    if (!fileSet.has(fullWebm) && fileSet.has(fullWebp)) {
      neededWebps.add(fullWebp);
    }
    for (const step of manifest.steps) {
      const hasStaticPng =
        step.stills.some((st) => fileSet.has(toRel(st))) ||
        (step.deliverables ?? []).some(
          (d) =>
            d.pdfPageFiles.some((pf) => fileSet.has(toRel(pf))) ||
            Boolean(d.mail?.imageFile && fileSet.has(toRel(d.mail.imageFile))),
        );
      if (!hasStaticPng) {
        const cand = step.webpClip ?? (step.clip ? step.clip.replace(/\.webm$/i, ".webp") : null);
        if (cand && fileSet.has(toRel(cand))) neededWebps.add(toRel(cand));
      }
    }
  };

  checkManifest(bundle.beforePrefix, bundle.before);
  checkManifest(bundle.afterPrefix, bundle.after);

  return bundle.files.filter((f) => !f.rel.endsWith(".webp") || neededWebps.has(f.rel));
}

export function parseGhVersion(versionOutput: string): [number, number, number] | null {
  const m = /gh version (\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isGhAttachSupportedVersion(versionOutput: string): boolean {
  const ver = parseGhVersion(versionOutput);
  if (!ver) return false;
  return ver[0] > 2 || (ver[0] === 2 && ver[1] >= 99);
}

/**
 * Builds an environment for invoking `gh ... --attach` using the local user's
 * stored `gh` OAuth session (`gho_...` / PAT) rather than any ambient `ghs_...`
 * GitHub App installation token (which GitHub `user-attachments` rejects).
 */
function ghUserAttachEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | null {
  const cleanEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (cleanEnv.GH_TOKEN?.trim().startsWith("ghs_")) delete cleanEnv.GH_TOKEN;
  if (cleanEnv.GITHUB_TOKEN?.trim().startsWith("ghs_")) delete cleanEnv.GITHUB_TOKEN;

  try {
    const verOut = execFileSync("gh", ["--version"], {
      env: cleanEnv,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!isGhAttachSupportedVersion(verOut)) return null;

    const tok = execFileSync("gh", ["auth", "token"], {
      env: cleanEnv,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!tok || tok.startsWith("ghs_")) return null;
    return cleanEnv;
  } catch {
    return null;
  }
}

type GhAttachTarget =
  | { kind: "pr-body"; number: number }
  | { kind: "pr-comment"; number: number }
  | { kind: "issue-comment"; number: number };

const GH_ATTACH_BATCH_SIZE = 45; // `gh --attach` allows up to 50 files per command

const OWW_STAGING_START = "<!-- oww-attach-staging -->";
const OWW_STAGING_END = "<!-- /oww-attach-staging -->";
const SLOT_LINE_PREFIX_RE = /^OWW_SLOT_(\d+):/;
const SLOT_URL_RE = /\((https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+)\)/i;

/**
 * Linear, backtracking-free extraction of `slotIndex -> user-attachments URL`
 * strictly within the `<!-- oww-attach-staging --> ... <!-- /oww-attach-staging -->`
 * block (avoids polynomial ReDoS on untrusted PR description text).
 */
export function extractUploadedSlotUrls(rewrittenBody: string): Map<number, string> {
  const result = new Map<number, string>();
  const startIdx = rewrittenBody.lastIndexOf(OWW_STAGING_START);
  if (startIdx < 0) return result;
  const endIdx = rewrittenBody.indexOf(OWW_STAGING_END, startIdx + OWW_STAGING_START.length);
  const block =
    endIdx >= 0
      ? rewrittenBody.slice(startIdx + OWW_STAGING_START.length, endIdx)
      : rewrittenBody.slice(startIdx + OWW_STAGING_START.length);

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    const prefix = SLOT_LINE_PREFIX_RE.exec(line);
    if (!prefix) continue;
    const urlMatch = SLOT_URL_RE.exec(line);
    if (urlMatch) {
      result.set(Number(prefix[1]), urlMatch[1]);
    }
  }
  return result;
}

function unclosedFenceCloser(markdown: string): string {
  let activeFence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!m) continue;
    const fence = m[1];
    if (!activeFence) {
      activeFence = fence;
    } else if (fence[0] === activeFence[0] && fence.length >= activeFence.length) {
      activeFence = null;
    }
  }
  return activeFence ? `\n${activeFence}\n` : "";
}

function uploadAndApplyViaGhAttach(opts: {
  target: GhAttachTarget;
  files: VerifyMediaFile[];
  captureDir: string;
  ghEnv: NodeJS.ProcessEnv;
  renderFinalMedia: (urlFor: (rel: string) => string) => string;
}): { markdown: string; locationUrl?: string } {
  const { target, files, captureDir, ghEnv, renderFinalMedia } = opts;
  assertEmulatorOnlyDir(captureDir);
  for (const f of files) {
    assertEmulatorOnlyFile(f.local);
  }

  const runGh = (args: string[], cwd?: string) =>
    execFileSync("gh", args, {
      cwd,
      env: ghEnv,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  const urlMap = new Map<string, string>();
  const stagingDir = mkdtempSync(path.join(tmpdir(), "oww-gh-attach-"));
  let originalPrBody = "";
  let prBodyMutated = false;
  let commentApiUrl = "";
  let commentHtmlUrl = "";
  let finalized = false;

  try {
    if (target.kind === "pr-body") {
      originalPrBody = runGh([
        "pr",
        "view",
        String(target.number),
        "-R",
        REPO,
        "--json",
        "body",
        "--jq",
        ".body",
      ]);
    }

    const fenceGuard = target.kind === "pr-body" ? unclosedFenceCloser(originalPrBody) : "";

    for (let offset = 0; offset < files.length; offset += GH_ATTACH_BATCH_SIZE) {
      const batch = files.slice(offset, offset + GH_ATTACH_BATCH_SIZE);
      const markerLines: string[] = [];
      const attachArgs: string[] = [];

      for (let i = 0; i < batch.length; i++) {
        const globalIdx = offset + i;
        const ext = path.extname(batch[i].local) || ".bin";
        const slotFile = `slot-${String(globalIdx).padStart(3, "0")}${ext}`;
        const slotAbs = path.join(stagingDir, slotFile);
        symlinkSync(path.resolve(batch[i].local), slotAbs);
        markerLines.push(`OWW_SLOT_${globalIdx}: ![slot-${globalIdx}](./${slotFile})`);
        attachArgs.push("--attach", `./${slotFile}`);
      }

      const stagingBlock = `${OWW_STAGING_START}\n${markerLines.join("\n")}\n${OWW_STAGING_END}`;
      const bodyFile = path.join(stagingDir, `batch-${offset}.md`);

      let rewrittenBody = "";
      if (target.kind === "pr-body") {
        writeFileSync(
          bodyFile,
          originalPrBody
            ? `${originalPrBody.trimEnd()}${fenceGuard}\n\n${stagingBlock}\n`
            : `${stagingBlock}\n`,
        );
        prBodyMutated = true;
        runGh(
          ["pr", "edit", String(target.number), "-R", REPO, "--body-file", bodyFile, ...attachArgs],
          stagingDir,
        );
        rewrittenBody = runGh([
          "pr",
          "view",
          String(target.number),
          "-R",
          REPO,
          "--json",
          "body",
          "--jq",
          ".body",
        ]);
      } else {
        writeFileSync(bodyFile, `${stagingBlock}\n`);
        const subcmd = target.kind === "pr-comment" ? "pr" : "issue";
        if (!commentApiUrl) {
          const out = runGh(
            [subcmd, "comment", String(target.number), "-R", REPO, "--body-file", bodyFile, ...attachArgs],
            stagingDir,
          );
          const idMatch = /issuecomment-(\d+)/.exec(out);
          if (!idMatch) {
            throw new Error(`Could not parse comment ID from gh output: ${out}`);
          }
          commentHtmlUrl = out.split(/\r?\n/).pop()?.trim() ?? out;
          commentApiUrl = `/repos/${REPO}/issues/comments/${idMatch[1]}`;
        } else {
          runGh(
            [
              subcmd,
              "comment",
              String(target.number),
              "-R",
              REPO,
              "--edit-last",
              "--body-file",
              bodyFile,
              ...attachArgs,
            ],
            stagingDir,
          );
        }
        rewrittenBody = runGh(["api", commentApiUrl, "--jq", ".body"]);
      }

      const extracted = extractUploadedSlotUrls(rewrittenBody);
      for (let i = 0; i < batch.length; i++) {
        const globalIdx = offset + i;
        const uploadedUrl = extracted.get(globalIdx);
        if (!uploadedUrl) {
          throw new Error(
            `gh --attach did not rewrite slot ${globalIdx} (${batch[i].rel}) to a user-attachments URL`,
          );
        }
        urlMap.set(batch[i].rel, uploadedUrl);
      }
    }

    const markdown = renderFinalMedia((rel) => {
      const u = urlMap.get(rel);
      if (!u) throw new Error(`Missing uploaded user-attachments URL for ${rel}`);
      return u;
    });

    const finalFile = path.join(stagingDir, "final.md");
    if (target.kind === "pr-body") {
      writeFileSync(finalFile, spliceMediaIntoBody(originalPrBody, markdown));
      runGh(["pr", "edit", String(target.number), "-R", REPO, "--body-file", finalFile]);
      finalized = true;
      return { markdown };
    }

    writeFileSync(finalFile, `${markdown}\n`);
    // Patch the exact comment ID via REST API instead of `--edit-last` so a
    // concurrent comment posted while attachments were uploading is never clobbered.
    runGh(["api", "-X", "PATCH", commentApiUrl, "-F", `body=@${finalFile}`]);
    finalized = true;
    return { markdown, locationUrl: commentHtmlUrl };
  } catch (err) {
    if (!finalized) {
      try {
        if (target.kind === "pr-body" && prBodyMutated) {
          const restoreFile = path.join(stagingDir, "restore-pr-body.md");
          writeFileSync(restoreFile, originalPrBody);
          runGh(["pr", "edit", String(target.number), "-R", REPO, "--body-file", restoreFile]);
        } else if (target.kind !== "pr-body" && commentApiUrl) {
          runGh(["api", "-X", "DELETE", commentApiUrl]);
        }
      } catch {
        // Best-effort rollback only; surface the primary upload error below.
      }
    }
    throw err;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function parsePublishCliArgs(argv: string[]): {
  title?: string;
  target: GhAttachTarget | null;
  slug?: string;
  dir?: string;
} {
  let title: string | undefined;
  let target: GhAttachTarget | null = null;
  const positional: string[] = [];

  const parsePositiveInt = (flag: string, val: string | undefined): number => {
    const clean = (val ?? "").replace(/^#/, "");
    const n = Number(clean);
    if (!/^\d+$/.test(clean) || !Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`${flag} requires a positive PR/issue number (got "${val ?? ""}")`);
    }
    return n;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--title") {
      title = argv[++i];
    } else if (arg === "--pr") {
      target = { kind: "pr-body", number: parsePositiveInt("--pr", argv[++i]) };
    } else if (arg === "--comment-pr") {
      target = { kind: "pr-comment", number: parsePositiveInt("--comment-pr", argv[++i]) };
    } else if (arg === "--comment-issue") {
      target = { kind: "issue-comment", number: parsePositiveInt("--comment-issue", argv[++i]) };
    } else {
      positional.push(arg);
    }
  }

  let slug: string | undefined;
  let dir: string | undefined;
  if (positional.length === 1) {
    dir = positional[0];
    slug = target
      ? `pr-${target.number}`
      : path.basename(path.resolve(dir)).replace(/[^A-Za-z0-9._-]+/g, "-") || "walkthrough";
  } else {
    [slug, dir] = positional;
  }

  return { title, target, slug, dir };
}

async function applyFallbackBodyUpdate(
  token: string,
  target: GhAttachTarget,
  markdown: string,
): Promise<void> {
  if (target.kind === "pr-body") {
    const pr = await gh<{ body: string | null }>(token, "GET", `/repos/${REPO}/pulls/${target.number}`);
    const nextBody = spliceMediaIntoBody(pr.body ?? "", markdown);
    await gh(token, "PATCH", `/repos/${REPO}/pulls/${target.number}`, { body: nextBody });
    return;
  }
  await gh(token, "POST", `/repos/${REPO}/issues/${target.number}/comments`, { body: markdown });
}

async function main(argv: string[]): Promise<void> {
  const { title, target, slug, dir } = parsePublishCliArgs(argv);

  if (!slug || !/^[A-Za-z0-9._-]+$/.test(slug) || !dir) {
    console.error(
      'usage: wq-media.ts [--pr <N> | --comment-pr <N> | --comment-issue <N>] [<issue-or-slug>] <capture-dir> [--title "…"]',
    );
    process.exit(2);
  }

  assertEmulatorOnlyDir(dir);

  const verifyBundle = listVerifyMedia(dir);
  const legacyCaptures = verifyBundle ? [] : listCaptures(dir);
  if (!verifyBundle && legacyCaptures.length === 0) {
    console.error(
      `no captures under ${dir} (expected before|after/<project>/<name>.png or .verify walkthrough layout with steps.json / stills/*.png)`,
    );
    process.exit(1);
  }

  // Primary path when targeting a PR or issue (`--pr`, `--comment-pr`, `--comment-issue`):
  // upload via `gh 2.99+ --attach` to GitHub `user-attachments` when user OAuth is active.
  if (target) {
    const ghEnv = ghUserAttachEnv();
    if (ghEnv) {
      const filesToAttach: VerifyMediaFile[] = verifyBundle
        ? selectFilesForGhAttach(verifyBundle)
        : legacyCaptures.map((c) => ({ rel: c.rel, local: path.join(dir, c.rel) }));
      const effectiveBundle: VerifyMediaBundle | null = verifyBundle
        ? { ...verifyBundle, files: filesToAttach }
        : null;

      const res = uploadAndApplyViaGhAttach({
        target,
        files: filesToAttach,
        captureDir: dir,
        ghEnv,
        renderFinalMedia: (urlFor) =>
          effectiveBundle
            ? renderVerifyMarkdown(effectiveBundle, urlFor, title)
            : renderMarkdown(legacyCaptures, urlFor, title),
      });
      if (res.locationUrl) {
        console.error(`[wq-media] Published via gh --attach: ${res.locationUrl}`);
      } else {
        console.error(`[wq-media] Updated PR #${target.number} via gh --attach`);
      }
      console.log(res.markdown);
      return;
    }
    console.error(
      "[wq-media] Local user `gh --attach` unavailable (requires gh >= 2.99 with non-ghs_ user auth); falling back to workqueue-media branch",
    );
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const isNumericIssue = /^\d+$/.test(slug);
  const prefix = `${isNumericIssue ? `issue-${slug}` : `verify-${slug}`}/${stamp}`;
  const commitMsg = isNumericIssue
    ? `media: issue #${slug} review captures`
    : `media: ${slug} walkthrough captures`;

  const token = resolveGithubToken();
  if (verifyBundle) {
    const sha = await publish(
      token,
      verifyBundle.files.map((f) => ({
        repoPath: `${prefix}/${f.rel}`,
        local: f.local,
      })),
      commitMsg,
      dir,
    );
    const url = (rel: string) =>
      `https://raw.githubusercontent.com/${REPO}/${sha}/${prefix}/${rel}`;
    const md = renderVerifyMarkdown(verifyBundle, url, title);
    if (target) await applyFallbackBodyUpdate(token, target, md);
    console.log(md);
    return;
  }

  const sha = await publish(
    token,
    legacyCaptures.map((c) => ({
      repoPath: `${prefix}/${c.rel}`,
      local: path.join(dir, c.rel),
    })),
    commitMsg,
    dir,
  );
  const url = (rel: string) =>
    `https://raw.githubusercontent.com/${REPO}/${sha}/${prefix}/${rel}`;
  const md = renderMarkdown(legacyCaptures, url, title);
  if (target) await applyFallbackBodyUpdate(token, target, md);
  console.log(md);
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
