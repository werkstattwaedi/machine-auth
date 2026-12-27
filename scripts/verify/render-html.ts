// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Reads recordings (`steps.json`, `journeys.json`, `verdict.json`) and builds
 * the PR walkthrough page (`npm run verify:page`). The release report is in
 * `release-report.ts`; both take their look and order from `report-theme.ts`
 * and `report-parts.ts`.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseWalkthrough } from "../check-walkthrough.ts";
import {
  deliverableShots,
  isBlocking,
  locatableShots,
  overallVerdict,
  plural,
  renderAttention,
  renderCounts,
  renderDeliverable,
  renderNotCovered,
  renderShot,
  renderVerdict,
  VERDICT_TONE,
  type Shot,
} from "./report-parts.ts";
import { escapeHtml, renderReportPage } from "./report-theme.ts";
import type {
  DossierBillArtifact,
  DossierDomainVerdict,
  DossierJourneyRecord,
  DossierVerdictLevel,
  RecordedRunManifest,
  RecordedStep,
  ViewportMeta,
} from "./types.ts";

function normalizePrsField(rawPrs: unknown): number[] | undefined {
  if (!Array.isArray(rawPrs)) return undefined;
  const nums = [
    ...new Set(
      rawPrs
        .map((v) => Number(v))
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    ),
  ];
  return nums.length > 0 ? nums : undefined;
}

/** Normalize either a `RecordedRunManifest` or a legacy `RecordedStep[]` array. */
export function normalizeRunManifest(raw: unknown): RecordedRunManifest {
  if (Array.isArray(raw)) {
    const steps: RecordedStep[] = raw.map((item, idx) => {
      const prs = normalizePrsField(item?.prs);
      return {
        index: typeof item?.index === "number" ? item.index : idx + 1,
        caption: String(item?.caption ?? `Step ${idx + 1}`),
        ...(item?.clip ? { clip: String(item.clip) } : {}),
        ...(item?.webpClip ? { webpClip: String(item.webpClip) } : {}),
        ...(prs ? { prs } : {}),
        stills: Array.isArray(item?.stills) ? item.stills.map(String) : [],
        ...(Array.isArray(item?.deliverables) ? { deliverables: item.deliverables } : {}),
      };
    });
    const filmed = steps.some((s) => Boolean(s.clip || s.webpClip));
    const defaultViewport: ViewportMeta = { width: 1280, height: 800, mobile: false };
    return { viewport: defaultViewport, filmed, steps };
  }
  const obj = (raw ?? {}) as Partial<RecordedRunManifest>;
  const steps: RecordedStep[] = Array.isArray(obj.steps)
    ? obj.steps.map((item, idx) => {
        const prs = normalizePrsField(item?.prs);
        return {
          index: typeof item?.index === "number" ? item.index : idx + 1,
          caption: String(item?.caption ?? `Step ${idx + 1}`),
          ...(item?.clip ? { clip: String(item.clip) } : {}),
          ...(item?.webpClip ? { webpClip: String(item.webpClip) } : {}),
          ...(prs ? { prs } : {}),
          stills: Array.isArray(item?.stills) ? item.stills.map(String) : [],
          ...(Array.isArray(item?.deliverables) ? { deliverables: item.deliverables } : {}),
        };
      })
    : [];
  const viewport: ViewportMeta = {
    width: Number(obj.viewport?.width ?? 1280),
    height: Number(obj.viewport?.height ?? 800),
    mobile: Boolean(obj.viewport?.mobile ?? (Number(obj.viewport?.width ?? 1280) < 600)),
  };
  const filmed =
    typeof obj.filmed === "boolean"
      ? obj.filmed
      : steps.some((s) => Boolean(s.clip || s.webpClip));
  return {
    viewport,
    filmed,
    ...(obj.webpVideo ? { webpVideo: String(obj.webpVideo) } : {}),
    steps,
  };
}

/** Pair steps between `before` and `after` by caption while preserving relative order. */
export function pairSteps(
  before: RecordedStep[],
  after: RecordedStep[],
): Array<{ caption: string; before?: RecordedStep; after?: RecordedStep }> {
  const rows: Array<{ caption: string; before?: RecordedStep; after?: RecordedStep }> = [];
  const rest = [...before];
  for (const step of after) {
    const at = rest.findIndex((s) => s.caption === step.caption);
    if (at >= 0) {
      for (const only of rest.splice(0, at)) {
        rows.push({ caption: only.caption, before: only });
      }
      rows.push({ caption: step.caption, before: rest.shift(), after: step });
    } else {
      rows.push({ caption: step.caption, after: step });
    }
  }
  for (const only of rest) {
    rows.push({ caption: only.caption, before: only });
  }
  return rows;
}

/** Label of a PR's verdict: nothing is deployed at that point. */
const PR_VERDICT_LABEL: Record<DossierVerdictLevel, string> = {
  "OK to deploy": "OK",
  "OK with remarks": "OK with remarks",
  "NOT OK": "NOT OK",
};

const VERSION_NAME = { before: "Before", after: "After" } as const;
type Version = keyof typeof VERSION_NAME;

export function buildWalkthroughHtml(opts: {
  title: string;
  intro?: string;
  who?: string;
  setup?: string;
  domainJourneys?: string[];
  after: RecordedRunManifest;
  before?: RecordedRunManifest | null;
  verdict?: DossierDomainVerdict | null;
  /** There is a verdict, but it is older than the recording. */
  verdictOutdated?: boolean;
}): string {
  const { title, after, before = null, verdict = null } = opts;
  const narrow = after.viewport.width <= 600;
  const runs: Array<[Version, RecordedRunManifest]> = before
    ? [
        ["before", before],
        ["after", after],
      ]
    : [["after", after]];
  const pairClass = before ? "pair" : "pair one";
  const nameOf = (v: Version, text: string) => (before ? `${VERSION_NAME[v]}: ${text}` : text);
  const label = (v: Version) => (before ? `<figcaption>${VERSION_NAME[v]}</figcaption>` : "");
  const video = (src: string, name: string, full = false) =>
    `<video${full ? ' class="full"' : ""} src="${escapeHtml(src)}" controls muted playsinline preload="metadata" aria-label="${escapeHtml(name)}"></video>`;
  const shotsOf = (v: Version, s: RecordedStep): Shot[] =>
    s.stills.map((rel) => ({
      rel: `${v}/${rel}`,
      src: `${v}/${rel}`,
      caption: nameOf(v, s.caption),
      narrow,
    }));
  const toDocShot =
    (v: Version) =>
    (rel: string, caption: string): Shot => ({
      rel: `${v}/${rel}`,
      src: `${v}/${rel}`,
      caption: nameOf(v, caption),
      narrow: false,
    });

  const steps = pairSteps(before?.steps ?? [], after.steps)
    .map((row) => {
      const cells = runs.map(([v, run]) => {
        const s = row[v];
        if (!s) {
          return `<figure>${label(v)}<div class="none">Not in this version</div></figure>`;
        }
        const clip = run.filmed && s.clip ? video(`${v}/${s.clip}`, nameOf(v, s.caption)) : "";
        const docs = (s.deliverables ?? []).map((d) => renderDeliverable(d, deliverableShots(d, toDocShot(v))));
        return `<figure>${label(v)}${clip}${shotsOf(v, s).map(renderShot).join("")}${docs.join("")}</figure>`;
      });
      return `<div class="step"><h3>${escapeHtml(row.caption)}</h3><div class="${pairClass}">${cells.join("")}</div></div>`;
    })
    .join("\n");

  const filmedRuns = runs.filter(([, run]) => run.filmed);
  const fullVideos =
    filmedRuns.length > 0
      ? `<div class="${pairClass}">${filmedRuns
          .map(([v]) => `<figure>${label(v)}${video(`${v}/video.webm`, nameOf(v, title), true)}</figure>`)
          .join("")}</div>${
          filmedRuns.length > 1
            ? '<button type="button" class="play">Play both from the start</button>'
            : ""
        }`
      : "";

  // "After" first: a finding that only gives a file name is about the new screen.
  const allShots = [...runs]
    .reverse()
    .flatMap(([v, run]) =>
      run.steps.flatMap((s) => [
        ...shotsOf(v, s),
        ...(s.deliverables ?? []).flatMap((d) => locatableShots(d, toDocShot(v))),
      ]),
    );

  const field = (name: string, value?: string) =>
    value ? `<p><strong>${name}:</strong> ${escapeHtml(value)}</p>` : "";
  const blocking = verdict?.findings.filter(isBlocking).length ?? 0;
  const remarks = (verdict?.findings.length ?? 0) - blocking;
  const level = verdict ? overallVerdict([verdict]) : null;
  // A result without a finding of its own would otherwise be shown nowhere.
  const results = (verdict?.journeyResults ?? [])
    .filter((r) => r.result === "FAIL" || (r.result === "REMARK" && verdict?.findings.length === 0))
    .map((r) => `${r.id}: ${r.result === "FAIL" ? "Fail" : "Remark"}${r.note ? `. ${r.note}` : ""}`);
  const header = [
    `<h1>${escapeHtml(title)}</h1>`,
    level
      ? renderVerdict(PR_VERDICT_LABEL[level], VERDICT_TONE[level])
      : renderVerdict("Not reviewed", "open"),
    renderCounts([
      ...(blocking > 0 ? [plural(blocking, "blocking finding")] : []),
      ...(verdict ? [plural(remarks, "remark")] : []),
      plural(after.steps.length, "step"),
      before ? "before and after" : "no version before",
    ]),
    opts.intro ? `<p>${escapeHtml(opts.intro)}</p>` : "",
    field("Who", opts.who),
    field("Setup", opts.setup),
  ].join("");

  const main = [
    verdict
      ? renderAttention([{ verdict, shots: allShots }], results)
      : renderAttention([], [
          opts.verdictOutdated
            ? "The review is older than the recording, so it doesn't count."
            : "Nobody has reviewed this recording yet.",
        ]),
    `<section><h2>What changed</h2>${fullVideos}${steps || "<p>No steps were recorded.</p>"}</section>`,
    renderNotCovered(verdict?.notCovered ?? [], verdict !== null),
    `<section class="mute"><p>Domain journeys: ${escapeHtml(opts.domainJourneys ? opts.domainJourneys.join(", ") || "none" : "not stated")}</p>${
      verdict
        ? `<p>Reviewed ${escapeHtml(verdict.auditedAt)} at <code>${escapeHtml(verdict.commit)}</code></p>`
        : ""
    }</section>`,
  ].join("\n");

  return renderReportPage({ title: `Walkthrough: ${title}`, header, main, wide: !narrow });
}

function copyRunMedia(srcVersionDir: string, dstVersionDir: string, manifest: RecordedRunManifest): void {
  mkdirSync(dstVersionDir, { recursive: true });
  for (const dirName of ["stills", "clips", "assets"]) {
    const sub = join(srcVersionDir, dirName);
    if (existsSync(sub)) {
      cpSync(sub, join(dstVersionDir, dirName), { recursive: true });
    }
  }
  if (manifest.filmed && existsSync(join(srcVersionDir, "video.webm"))) {
    cpSync(join(srcVersionDir, "video.webm"), join(dstVersionDir, "video.webm"));
  }
  if (manifest.filmed && existsSync(join(srcVersionDir, "video.webp"))) {
    cpSync(join(srcVersionDir, "video.webp"), join(dstVersionDir, "video.webp"));
  }
  // Copy any explicitly referenced relative files outside standard subdirs.
  const refs = new Set<string>();
  if (manifest.webpVideo) refs.add(manifest.webpVideo);
  for (const step of manifest.steps) {
    if (step.clip) refs.add(step.clip);
    if (step.webpClip) refs.add(step.webpClip);
    for (const st of step.stills) refs.add(st);
    for (const d of step.deliverables ?? []) {
      for (const pf of d.pdfPageFiles) refs.add(pf);
      if (d.mail?.imageFile) refs.add(d.mail.imageFile);
    }
  }
  const srcRoot = resolve(srcVersionDir);
  const dstRoot = resolve(dstVersionDir);
  for (const rel of refs) {
    const srcFile = resolve(srcRoot, rel);
    if (!srcFile.startsWith(srcRoot + sep)) {
      throw new Error(`Refusing path traversal outside run media directory: "${rel}"`);
    }
    const cleanRel = relative(srcRoot, srcFile);
    const dstFile = resolve(dstRoot, cleanRel);
    if (!dstFile.startsWith(dstRoot + sep)) {
      throw new Error(`Refusing destination path traversal: "${rel}"`);
    }
    if (existsSync(srcFile) && !existsSync(dstFile)) {
      mkdirSync(dirname(dstFile), { recursive: true });
      cpSync(srcFile, dstFile);
    }
  }
}

/** Recorded again after the review: nobody has looked at these screens. */
export function isReviewOutdated(verdictPath: string, recordings: string[]): boolean {
  if (!existsSync(verdictPath)) return false;
  const reviewedAt = statSync(verdictPath).mtimeMs;
  return recordings.some((path) => existsSync(path) && statSync(path).mtimeMs > reviewedAt);
}

export function renderWalkthroughPage(opts: {
  dir: string;
  title: string;
  intro?: string;
}): string {
  const { dir, title, intro } = opts;
  const hasAfterSubdir = existsSync(join(dir, "after", "steps.json"));
  const hasRootSteps = !hasAfterSubdir && existsSync(join(dir, "steps.json"));
  if (!hasAfterSubdir && !hasRootSteps) {
    throw new Error(`No after/steps.json (or steps.json) found in ${dir}`);
  }

  const afterSrcDir = hasAfterSubdir ? join(dir, "after") : dir;
  const afterManifest = normalizeRunManifest(
    JSON.parse(readFileSync(join(afterSrcDir, "steps.json"), "utf-8")),
  );

  const beforeSrcDir = join(dir, "before");
  const beforeManifest =
    hasAfterSubdir && existsSync(join(beforeSrcDir, "steps.json"))
      ? normalizeRunManifest(JSON.parse(readFileSync(join(beforeSrcDir, "steps.json"), "utf-8")))
      : null;

  const verdictPath = join(dir, "verdict.json");
  const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
    ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
    : null;

  const verdictOutdated = isReviewOutdated(verdictPath, [
    join(afterSrcDir, "steps.json"),
    ...(beforeManifest ? [join(beforeSrcDir, "steps.json")] : []),
  ]);

  const pageDir = join(dir, "page");
  rmSync(pageDir, { recursive: true, force: true });
  mkdirSync(pageDir, { recursive: true });

  copyRunMedia(afterSrcDir, join(pageDir, "after"), afterManifest);
  if (beforeManifest) {
    copyRunMedia(beforeSrcDir, join(pageDir, "before"), beforeManifest);
  }

  const notesPath = join(dir, "walkthrough.md");
  const notes = existsSync(notesPath)
    ? parseWalkthrough(readFileSync(notesPath, "utf-8"))
    : undefined;

  // The parser returns no journeys for "none" and for a missing field alike.
  const journeysStated =
    notes?.kind === "section" &&
    (notes.domainJourneys.length > 0 || /^\s*\*\*domain journeys:?\*\*:?\s*none\b/im.test(notes.text));

  const html = buildWalkthroughHtml({
    title,
    intro,
    ...(notes?.kind === "section"
      ? { who: notes.who, setup: notes.setup, ...(journeysStated ? { domainJourneys: notes.domainJourneys } : {}) }
      : {}),
    after: afterManifest,
    before: beforeManifest,
    verdict: verdictOutdated ? null : verdict,
    verdictOutdated,
  });
  const outHtml = join(pageDir, "index.html");
  writeFileSync(outHtml, html);
  return outHtml;
}

export interface StepZeroRecording {
  changesDir: string;
  mediaDir: string;
  manifest: RecordedRunManifest;
  verdict: DossierDomainVerdict | null;
  /** The verdict is older than the recording. */
  verdictOutdated: boolean;
  prs: number[];
  pngFiles: string[];
}

export function loadStepZeroRecording(dossierRootDir: string): StepZeroRecording | null {
  const changesDir = join(dossierRootDir, "changes");
  if (!existsSync(changesDir)) return null;

  const afterStepsPath = join(changesDir, "after", "steps.json");
  const rootStepsPath = join(changesDir, "steps.json");
  let mediaDir: string;
  let stepsPath: string;
  if (existsSync(afterStepsPath)) {
    mediaDir = join(changesDir, "after");
    stepsPath = afterStepsPath;
  } else if (existsSync(rootStepsPath)) {
    mediaDir = changesDir;
    stepsPath = rootStepsPath;
  } else {
    return null;
  }

  const manifest = normalizeRunManifest(JSON.parse(readFileSync(stepsPath, "utf-8")));
  const verdictPath = existsSync(join(changesDir, "verdict.json"))
    ? join(changesDir, "verdict.json")
    : join(mediaDir, "verdict.json");
  const verdict: DossierDomainVerdict | null = existsSync(verdictPath)
    ? (JSON.parse(readFileSync(verdictPath, "utf-8")) as DossierDomainVerdict)
    : null;

  const prSet = new Set<number>();
  const pngSet = new Set<string>();
  const relPrefix = mediaDir === changesDir ? "changes" : "changes/after";
  for (const step of manifest.steps) {
    for (const pr of step.prs ?? []) prSet.add(pr);
    for (const st of step.stills) pngSet.add(`${relPrefix}/${st}`);
    for (const d of step.deliverables ?? []) {
      for (const pf of d.pdfPageFiles) pngSet.add(`${relPrefix}/${pf}`);
      if (d.mail?.imageFile) pngSet.add(`${relPrefix}/${d.mail.imageFile}`);
    }
  }

  return {
    changesDir,
    mediaDir,
    manifest,
    verdict,
    verdictOutdated: isReviewOutdated(verdictPath, [stepsPath]),
    prs: [...prSet].sort((a, b) => a - b),
    pngFiles: [...pngSet],
  };
}

export function isDomainReviewOutdated(domainDir: string): boolean {
  if (!existsSync(domainDir)) return false;
  const recordings = readdirSync(domainDir).filter((f) => f.endsWith("journeys.json"));
  return isReviewOutdated(
    join(domainDir, "verdict.json"),
    recordings.map((f) => join(domainDir, f)),
  );
}

export function loadDomainJourneys(domainDir: string): DossierJourneyRecord[] {
  const byId = new Map<string, DossierJourneyRecord>();

  // Legacy per-suite files first (`checkout-journeys.json`, `admin-journeys.json`, etc.).
  if (existsSync(domainDir)) {
    const legacyFiles = readdirSync(domainDir)
      .filter((f) => f.endsWith("-journeys.json"))
      .sort();
    for (const file of legacyFiles) {
      const parsed = JSON.parse(readFileSync(join(domainDir, file), "utf-8")) as DossierJourneyRecord[];
      for (const j of parsed) byId.set(j.id, j);
    }
  }

  // Unified `journeys.json` takes precedence if both exist.
  const unifiedPath = join(domainDir, "journeys.json");
  if (existsSync(unifiedPath)) {
    const parsed = JSON.parse(readFileSync(unifiedPath, "utf-8")) as DossierJourneyRecord[];
    for (const j of parsed) byId.set(j.id, j);
  }

  return [...byId.values()];
}
