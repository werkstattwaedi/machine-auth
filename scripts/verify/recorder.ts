// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Offscreen walkthrough & dossier recorder (ADR-0059): captures clean device-scale
 * PNG stills and optionally composites Playwright screencast frames on an offscreen
 * `<canvas>` (with header captions, red tap rings, speed badges, and multi-page
 * PDF / EMAIL_CONTRACT overlays) into VP9 `.webm` video + per-step clips.
 *
 * Starts and rests in `speed = Infinity` between actions so 100% of interactive
 * CLI / LLM thinking pauses are cut out of the video timeline automatically.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Browser, Page } from "@playwright/test";
import { timeline, type SpeedChange } from "./timeline.ts";
import { AnimatedWebpBuilder } from "./webp-anim.ts";
import type {
  DossierBillArtifact,
  RecordedRunManifest,
  RecordedStep,
  ViewportMeta,
} from "./types.ts";

const FPS = 25;
/** Visual quiet threshold before stretching the remaining viewer reading pause. */
const QUIET_MS = 300;
const STRETCHED_MS = 80;
/** Tap ring duration & quantization step in video milliseconds. */
const RING_MS = 960;
const RING_STEP_MS = 120;

interface Frame {
  t: number;
  data: string;
  type: "jpeg" | "png";
}

interface StepEntry {
  t: number;
  step: RecordedStep;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function findLastIndex<T>(arr: readonly T[], pred: (item: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i])) return i;
  }
  return -1;
}

function findLast<T>(arr: readonly T[], pred: (item: T) => boolean): T | undefined {
  const idx = findLastIndex(arr, pred);
  return idx >= 0 ? arr[idx] : undefined;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "screen";

/**
 * Computes an even header height large enough that `maxLines` of wrapped caption text
 * never collide with the yellow speed badge drawn at `head - (phone ? 38 : 28)`.
 */
export function computeHeaderHeight(maxLines: number, phone: boolean): number {
  const lines = Math.max(1, maxLines);
  const fontSize = phone ? 31 : 24;
  const lineAdvance = fontSize * 1.3;
  const captionBottom = 20 + (lines - 1) * lineAdvance + fontSize;
  const badgeReserve = phone ? 16 + 38 : 14 + 28;
  const minHead = phone ? 200 : 110;
  let head = Math.max(minHead, Math.ceil(captionBottom + badgeReserve));
  if (head % 2 !== 0) head += 1;
  return head;
}

/**
 * Browser-side `<canvas>` script installed as a raw JS string so `tsx`/esbuild
 * `__name` helpers never leak into `page.evaluate(...)`.
 */
const STUDIO_SCRIPT = `(() => {
  function wrapCaption(ctx, caption, maxWidth) {
    const lines = [""];
    for (const word of String(caption || "").split(/\\s+/).filter(Boolean)) {
      const longer = (lines[lines.length - 1] + " " + word).trim();
      if (lines[lines.length - 1] && ctx.measureText(longer).width > maxWidth) {
        lines.push(word);
      } else {
        lines[lines.length - 1] = longer;
      }
    }
    return lines;
  }

  window.__measureMaxLines = (captions, width, phone) => {
    const c = document.createElement("canvas");
    const g = c.getContext("2d");
    const size = phone ? 31 : 24;
    g.font = "500 " + size + "px system-ui, sans-serif";
    let maxLines = 1;
    for (const cap of captions) {
      const lines = wrapCaption(g, cap, width - 56);
      if (lines.length > maxLines) maxLines = lines.length;
    }
    return maxLines;
  };

  let currentImg = null;
  let currentIsPage = false;

  window.__drawFrame = async (o) => {
    if (o.data) {
      const resp = await fetch("data:image/" + o.type + ";base64," + o.data);
      const nextImg = await createImageBitmap(await resp.blob());
      if (currentImg && typeof currentImg.close === "function") {
        currentImg.close();
      }
      currentImg = nextImg;
      currentIsPage = o.type === "png";
    }
    const c = document.getElementById("c");
    const g = c.getContext("2d");
    g.fillStyle = "#d4d7dc";
    g.fillRect(0, o.head, o.width, o.screen);
    if (currentImg) {
      if (currentIsPage) {
        const k = Math.min((o.width - 40) / currentImg.width, (o.screen - 40) / currentImg.height);
        g.drawImage(
          currentImg,
          (o.width - currentImg.width * k) / 2,
          o.head + (o.screen - currentImg.height * k) / 2,
          currentImg.width * k,
          currentImg.height * k
        );
      } else {
        g.drawImage(currentImg, 0, o.head, o.width, o.screen);
      }
    }
    g.fillStyle = "#1f2937";
    g.fillRect(0, 0, o.width, o.head);
    const size = o.phone ? 31 : 24;
    g.fillStyle = "#fff";
    g.font = "500 " + size + "px system-ui, sans-serif";
    g.textBaseline = "top";
    const lines = wrapCaption(g, o.caption, o.width - 56);
    for (let i = 0; i < lines.length; i++) {
      g.fillText(lines[i], 28, 20 + i * size * 1.3);
    }
    if (o.badge) {
      g.font = "600 " + (o.phone ? 25 : 18) + "px system-ui, sans-serif";
      g.fillStyle = "#fcd34d";
      g.fillText(o.badge, 28, o.head - (o.phone ? 38 : 28));
    }
    if (o.ring) {
      const r = (o.phone ? 34 : 24) + (o.ring.age / 1000) * 26;
      g.globalAlpha = o.ring.age > 700 ? Math.max(0, 1 - (o.ring.age - 700) / 300) : 1;
      g.beginPath();
      g.arc(o.ring.x * o.scale, o.head + o.ring.y * o.scale, r, 0, Math.PI * 2);
      g.fillStyle = "rgba(220,38,38,.28)";
      g.fill();
      g.lineWidth = 6;
      g.strokeStyle = "#dc2626";
      g.stroke();
      g.globalAlpha = 1;
    }
    return {
      jpeg: c.toDataURL("image/jpeg", 0.93),
      webp: c.toDataURL("image/webp", 0.82),
    };
  };
})();`;

export interface RecorderOptions {
  outDir: string;
  filmed: boolean;
  mobile?: boolean;
  /** Optional prefix prepended to still and clip stems (e.g. `"admin-"`). */
  sessionPrefix?: string;
  /** Optional shared 1-based step index allocator across multi-session runs. */
  nextStepIndex?: () => number;
  /** Optional shared 1-based still index allocator across multi-session runs. */
  nextStillIndex?: () => number;
  /** Full-run `.webm` filename inside `outDir` (defaults to `"video.webm"`). */
  videoFileName?: string;
  /** Write `<outDir>/steps.json` on `finish()` (defaults to `true`; `false` when `browser-core` merges sessions). */
  writeManifest?: boolean;
}

/**
 * Ensures every step that captured at least one still in `--video` mode gets ~1.2s
 * of video frames even if no `withAction` ran inside that step, without truncating
 * on internal `Infinity` entries or clobbering a same-millisecond active speed at `to`.
 */
export function computeEffectiveSpeeds(
  speeds: readonly SpeedChange[],
  steps: ReadonlyArray<{ t: number; hasStills: boolean }>,
  end: number,
): SpeedChange[] {
  let merged = [...speeds];
  for (const [idx, entry] of steps.entries()) {
    const from = entry.t;
    const to = steps[idx + 1]?.t ?? end;
    if (to - from < 4) continue;
    const hasActive = speeds.some((s, i) => {
      if (s.v === Infinity || s.v <= 0) return false;
      const segEnd = speeds[i + 1]?.t ?? end;
      return Math.max(s.t, from) < Math.min(segEnd, to);
    });
    if (!hasActive && entry.hasStills) {
      const priorSpeed = findLast(speeds, (s) => s.t <= to)?.v ?? Infinity;
      merged = merged.filter(
        (s) => !(s.t >= from && s.t < to && (s.v === Infinity || s.v <= 0)),
      );
      const dt = to - from;
      merged.push({ t: from, v: Math.min(1, Math.max(0.001, dt / 1200)) });
      if (!speeds.some((s) => s.t === to) && !merged.some((s) => s.t === to)) {
        merged.push({ t: to, v: priorSpeed });
      }
    }
  }
  return merged.sort((a, b) => a.t - b.t);
}

export class Recorder {
  private readonly outDir: string;
  private readonly filmed: boolean;
  private readonly viewportMeta: ViewportMeta;
  private readonly sessionPrefix: string;
  private readonly allocStepIndex: () => number;
  private readonly allocStillIndex: () => number;
  private readonly videoFileName: string;
  private readonly writeManifest: boolean;
  private readonly frames: Frame[] = [];
  private readonly taps: { t: number; x: number; y: number }[] = [];
  private readonly speeds: SpeedChange[] = [];
  private readonly stepEntries: StepEntry[] = [];
  private speed = Infinity;
  private stillCount = 0;
  private stepCount = 0;
  private lastFrame = 0;
  /** Saved live browser frame while a PDF/mail PNG overlay is displayed. */
  private behind: Frame | null = null;
  private encodedWebpVideo: string | undefined;
  private finishedManifest: RecordedRunManifest | null = null;

  private constructor(
    private readonly page: Page,
    private readonly browser: Browser,
    opts: RecorderOptions,
  ) {
    this.outDir = opts.outDir;
    this.filmed = opts.filmed;
    this.sessionPrefix = opts.sessionPrefix ?? "";
    this.allocStepIndex = opts.nextStepIndex ?? (() => ++this.stepCount);
    this.allocStillIndex = opts.nextStillIndex ?? (() => ++this.stillCount);
    this.videoFileName = opts.videoFileName ?? "video.webm";
    this.writeManifest = opts.writeManifest ?? true;
    const view = page.viewportSize();
    if (!view) throw new Error("Recorder requires a page with an explicit viewportSize");
    this.viewportMeta = {
      width: view.width,
      height: view.height,
      mobile: opts.mobile ?? view.width < 600,
    };
    mkdirSync(join(this.outDir, "stills"), { recursive: true });
    if (this.filmed) {
      mkdirSync(join(this.outDir, "clips"), { recursive: true });
    }
    this.idle();
  }

  static async start(
    page: Page,
    browser: Browser,
    opts: RecorderOptions,
  ): Promise<Recorder> {
    const rec = new Recorder(page, browser, opts);
    if (rec.filmed) {
      const screencast = (page as unknown as {
        screencast?: {
          start: (o: {
            size: { width: number; height: number };
            quality: number;
            fps: number;
            onFrame: (f: { data: Buffer }) => void;
          }) => Promise<void>;
        };
      }).screencast;
      if (!screencast) {
        throw new Error("Playwright page.screencast is unavailable in this Playwright build");
      }
      await screencast.start({
        size: {
          width: rec.viewportMeta.width * 2,
          height: rec.viewportMeta.height * 2,
        },
        quality: 90,
        fps: FPS,
        onFrame: (f) => {
          const frame: Frame = { t: Date.now(), data: f.data.toString("base64"), type: "jpeg" };
          rec.lastFrame = frame.t;
          if (rec.behind) rec.behind = frame;
          else rec.frames.push(frame);
        },
      });
      const deadline = Date.now() + 10_000;
      while (rec.frames.length === 0) {
        if (Date.now() > deadline) throw new Error("the screencast delivered no initial frame");
        await sleep(20);
      }
      rec.idle();
    }
    return rec;
  }

  get isFilmed(): boolean {
    return this.filmed;
  }

  get viewport(): ViewportMeta {
    return this.viewportMeta;
  }

  startStep(caption: string, opts?: { prs?: number[] }): RecordedStep {
    this.leaveOverlay();
    const index = this.allocStepIndex();
    const n = String(index).padStart(2, "0");
    const stem = `${n}-${this.sessionPrefix}${slug(caption)}`;
    const step: RecordedStep = {
      index,
      caption,
      ...(this.filmed
        ? {
            clip: `clips/${stem}.webm`,
            webpClip: `clips/${stem}.webp`,
          }
        : {}),
      ...(opts?.prs && opts.prs.length > 0 ? { prs: [...opts.prs] } : {}),
      stills: [],
      deliverables: [],
    };
    this.stepEntries.push({ t: Date.now(), step });
    return step;
  }

  currentStep(): RecordedStep | undefined {
    return this.stepEntries.at(-1)?.step;
  }

  ensureStep(defaultCaption?: string): RecordedStep {
    return this.currentStep() ?? this.startStep(defaultCaption ?? "Screen");
  }

  async withAction<T>(
    fn: () => Promise<T>,
    opts?: { prePauseMs?: number; postPauseMs?: number; speed?: number },
  ): Promise<T> {
    this.leaveOverlay();
    if (!this.filmed) {
      return await fn();
    }
    const actionSpeed = opts?.speed ?? 1;
    const prePauseMs = opts?.prePauseMs ?? 0;
    const postPauseMs = opts?.postPauseMs ?? 1200;
    this.setSpeed(actionSpeed);
    try {
      if (prePauseMs > 0) {
        await this.pause(prePauseMs);
      }
      const res = await fn();
      if (postPauseMs > 0) {
        await this.pause(postPauseMs);
      }
      return res;
    } finally {
      this.idle();
    }
  }

  /**
   * Holds `ms` of video viewing time when `filmed`: records live motion at normal speed
   * until the page has been visually quiet for `QUIET_MS`, then stretches a short
   * `STRETCHED_MS` wall-clock sleep to fill the remaining viewer reading pause.
   */
  async pause(ms: number): Promise<void> {
    if (!this.filmed || ms <= 0) return;
    const from = Date.now();
    while (Date.now() - from < ms && Date.now() - Math.max(from, this.lastFrame) < QUIET_MS) {
      await sleep(20);
    }
    const left = ms - (Date.now() - from);
    if (left <= 0) return;
    const before = this.speed;
    this.setSpeed(1);
    const stretch = this.speeds.at(-1)!;
    await sleep(Math.min(left, STRETCHED_MS));
    stretch.v = Math.min(1, Math.max(0.001, (Date.now() - stretch.t) / left));
    this.setSpeed(before);
  }

  recordTap(x: number, y: number): void {
    this.leaveOverlay();
    this.taps.push({ t: Date.now(), x, y });
  }

  async shootStill(name?: string, opts?: { scrolled?: boolean }): Promise<string[]> {
    this.leaveOverlay();
    const label = name || this.currentStep()?.caption || "screen";
    const step = this.ensureStep(name ?? "Screen");
    const before = this.speed;
    this.idle();
    const saved: string[] = [];
    try {
      saved.push(await this.captureOneStill(step, label));
      if (opts?.scrolled) {
        const prevTop = await this.page
          .evaluate(() => {
            const el = document.scrollingElement;
            if (!el) return null;
            const was = el.scrollTop;
            el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
            return Math.abs(el.scrollTop - was) > 8 ? was : null;
          })
          .catch(() => null);
        if (prevTop !== null) {
          await sleep(250);
          saved.push(await this.captureOneStill(step, `${label}-scrolled`));
          await this.page
            .evaluate((y) => {
              document.scrollingElement?.scrollTo({ top: y, behavior: "instant" });
            }, prevTop)
            .catch(() => undefined);
          await sleep(250);
        }
      }
      return saved;
    } finally {
      this.setSpeed(before);
    }
  }

  async showImagePages(absPngFiles: string[], label?: string): Promise<string[]> {
    const step = this.ensureStep(label ?? "Document");
    const baseName = label ? slug(label) : "";
    const saved: string[] = [];
    const buffers: Buffer[] = [];

    const before = this.speed;
    this.idle();
    for (const [idx, srcPath] of absPngFiles.entries()) {
      const pageSuffix = absPngFiles.length > 1 ? `-p${idx + 1}` : "";
      const stem =
        (baseName || slug(basename(srcPath).replace(/\.png$/i, ""))) + pageSuffix;
      const rel = this.nextStillRelPath(step, stem);
      const dest = join(this.outDir, rel);
      copyFileSync(srcPath, dest);
      saved.push(dest);
      if (this.filmed) {
        buffers.push(readFileSync(dest));
      }
    }

    if (this.filmed && buffers.length > 0) {
      this.behind ??= this.frames.at(-1) ?? null;
      this.setSpeed(1);
      try {
        for (const png of buffers) {
          this.frames.push({ t: Date.now(), data: png.toString("base64"), type: "png" });
          await this.pause(2200);
        }
      } finally {
        this.idle();
      }
    } else {
      this.setSpeed(before);
    }

    return saved;
  }

  attachDeliverable(deliverable: DossierBillArtifact): void {
    const step = this.ensureStep(deliverable.label || "Deliverable");
    (step.deliverables ??= []).push(deliverable);
  }

  async finish(): Promise<RecordedRunManifest> {
    if (this.finishedManifest) return this.finishedManifest;
    this.leaveOverlay();
    const end = Date.now();
    if (this.filmed) {
      const screencast = (this.page as unknown as { screencast?: { stop: () => Promise<void> } })
        .screencast;
      await screencast?.stop().catch(() => undefined);
      await this.encode(end);
    }
    const manifest: RecordedRunManifest = {
      viewport: this.viewportMeta,
      filmed: this.filmed,
      ...(this.encodedWebpVideo ? { webpVideo: this.encodedWebpVideo } : {}),
      steps: this.stepEntries.map((e) => e.step),
    };
    if (this.writeManifest) {
      writeFileSync(join(this.outDir, "steps.json"), JSON.stringify(manifest, null, 2) + "\n");
    }
    this.finishedManifest = manifest;
    return manifest;
  }

  private idle(): void {
    this.setSpeed(Infinity);
  }

  private setSpeed(v: number): void {
    this.speed = v;
    this.speeds.push({ t: Date.now(), v });
  }

  private leaveOverlay(): void {
    if (!this.behind) return;
    this.frames.push({ ...this.behind, t: Date.now() });
    this.behind = null;
  }

  private nextStillRelPath(step: RecordedStep, name: string): string {
    const rel = `stills/${String(this.allocStillIndex()).padStart(2, "0")}-${this.sessionPrefix}${slug(name)}.png`;
    step.stills.push(rel);
    return rel;
  }

  private async captureOneStill(step: RecordedStep, name: string): Promise<string> {
    await this.settled(3000);
    const rel = this.nextStillRelPath(step, name);
    const abs = join(this.outDir, rel);
    await this.page.screenshot({ path: abs, scale: "device", caret: "hide" });
    return abs;
  }

  /** Waits for finite CSS transitions/animations (dialogs, sheets, menus) without blocking on infinite spinners. */
  private async settled(atMostMs: number): Promise<void> {
    await this.page
      .evaluate(async (ms) => {
        const ending = document
          .getAnimations()
          .filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime ?? 0)));
        await Promise.race([
          Promise.allSettled(ending.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, ms)),
        ]);
      }, atMostMs)
      .catch(() => undefined);
  }

  private effectiveSpeeds(end: number): SpeedChange[] {
    return computeEffectiveSpeeds(
      this.speeds,
      this.stepEntries.map((e) => ({ t: e.t, hasStills: e.step.stills.length > 0 })),
      end,
    );
  }

  private async encode(end: number): Promise<void> {
    if (this.stepEntries.length === 0 || this.frames.length === 0) {
      for (const e of this.stepEntries) {
        delete e.step.clip;
        delete e.step.webpClip;
      }
      return;
    }
    const speeds = this.effectiveSpeeds(end);
    const sampleTicks = [...timeline(speeds, end, FPS)].filter((tick) =>
      this.stepEntries.some((s) => s.t <= tick.t),
    );
    if (sampleTicks.length === 0) {
      for (const e of this.stepEntries) {
        delete e.step.clip;
        delete e.step.webpClip;
      }
      return;
    }

    const phone = this.viewportMeta.mobile || this.viewportMeta.width < 600;
    const width = phone ? 720 : this.viewportMeta.width - (this.viewportMeta.width % 2);
    const screen =
      Math.round((this.viewportMeta.height * width) / this.viewportMeta.width / 2) * 2;

    const context = await this.browser.newContext({
      viewport: { width, height: 300 },
      deviceScaleFactor: 1,
    });
    const studio = await context.newPage();
    await studio.setContent(`<!doctype html><script>${STUDIO_SCRIPT}</script>`);
    const maxLines = await studio.evaluate(
      `window.__measureMaxLines(${JSON.stringify(
        this.stepEntries.map((e) => e.step.caption),
      )}, ${width}, ${phone})`,
    ) as number;
    const head = computeHeaderHeight(maxLines, phone);
    const totalHeight = head + screen;
    await studio.setViewportSize({ width, height: totalHeight });
    await studio.setContent(
      `<!doctype html><body style="margin:0"><canvas id="c" width="${width}" height="${totalHeight}"></canvas><script>${STUDIO_SCRIPT}</script></body>`,
    );

    const frameMs = Math.round(1000 / FPS);
    const webpVideoName = `${this.videoFileName.replace(/\.webm$/i, "")}.webp`;
    const all = new Encoder(join(this.outDir, this.videoFileName));
    const allWebp = new AnimatedWebpBuilder(width, totalHeight);
    let clip: Encoder | null = null;
    let clipWebp: AnimatedWebpBuilder | null = null;
    let clipEntry: StepEntry | null = null;
    const stepsWithFrames = new Set<RecordedStep>();
    let drawn = "";
    let sent = -1;
    let jpeg = Buffer.alloc(0);
    let webp = Buffer.alloc(0);
    let ringOf: { t: number; x: number; y: number } | undefined;
    let ringSince = 0;
    const closing: Promise<void>[] = [];
    const close = (e: Encoder) => {
      const closed = e.close();
      closed.catch(() => {});
      closing.push(closed);
    };
    const flushClipWebp = () => {
      if (clipWebp && clipWebp.frameCount > 0 && clipEntry?.step.webpClip) {
        writeFileSync(join(this.outDir, clipEntry.step.webpClip), clipWebp.build());
      }
      clipWebp = null;
    };

    try {
      for (const { t, v } of sampleTicks) {
        const entry = findLast(this.stepEntries, (s) => s.t <= t);
        if (!entry) continue;
        if (entry !== clipEntry) {
          if (clip) close(clip);
          flushClipWebp();
          clip = new Encoder(join(this.outDir, entry.step.clip!));
          clipWebp = new AnimatedWebpBuilder(width, totalHeight);
          clipEntry = entry;
        }
        stepsWithFrames.add(entry.step);
        const index = Math.max(findLastIndex(this.frames, (f) => f.t <= t), 0);
        const tap = findLast(this.taps, (x) => x.t <= t);
        if (tap !== ringOf) {
          ringOf = tap;
          ringSince = all.frames;
        }
        const age = Math.floor(((all.frames - ringSince) * 1000) / FPS / RING_STEP_MS) * RING_STEP_MS;
        const ring = tap && age < RING_MS ? { x: tap.x, y: tap.y, age } : null;
        const badge = v > 1 ? `${Math.round(v * 10) / 10}× speed` : "";
        const key = [index, entry.t, badge, ring?.age].join("|");
        if (key !== drawn) {
          const frame = this.frames[index];
          const payload = {
            data: index !== sent ? frame.data : null,
            type: frame.type,
            caption: entry.step.caption,
            badge,
            ring,
            width,
            head,
            screen,
            scale: width / this.viewportMeta.width,
            phone,
          };
          const urls = (await studio.evaluate(
            `window.__drawFrame(${JSON.stringify(payload)})`,
          )) as { jpeg: string; webp: string };
          jpeg = Buffer.from(urls.jpeg.slice(urls.jpeg.indexOf(",") + 1), "base64");
          webp = Buffer.from(urls.webp.slice(urls.webp.indexOf(",") + 1), "base64");
          sent = index;
          drawn = key;
        }
        await all.write(jpeg);
        await clip!.write(jpeg);
        allWebp.addFrame(key, webp, frameMs);
        clipWebp!.addFrame(key, webp, frameMs);
      }
    } finally {
      if (clip) close(clip);
      flushClipWebp();
      if (allWebp.frameCount > 0) {
        writeFileSync(join(this.outDir, webpVideoName), allWebp.build());
        this.encodedWebpVideo = webpVideoName;
      }
      await Promise.all([...closing, all.close()]);
      await context.close();
    }

    for (const e of this.stepEntries) {
      if (!stepsWithFrames.has(e.step)) {
        delete e.step.clip;
        delete e.step.webpClip;
      }
    }
  }
}

export function findPlaywrightFfmpeg(): string | undefined {
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    join(
      homedir(),
      process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright",
    );
  const name =
    process.platform === "darwin"
      ? "ffmpeg-mac"
      : process.platform === "win32"
        ? "ffmpeg-win64.exe"
        : "ffmpeg-linux";
  return (existsSync(cache) ? readdirSync(cache) : [])
    .filter((d) => d.startsWith("ffmpeg"))
    .sort()
    .reverse()
    .map((d) => join(cache, d, name))
    .find(existsSync);
}

function ffmpegPath(): string {
  const found = findPlaywrightFfmpeg();
  if (!found) {
    throw new Error("Playwright's ffmpeg is missing: run `npx playwright install ffmpeg`");
  }
  return found;
}

class Encoder {
  frames = 0;
  private readonly proc: ChildProcess;
  private readonly closed: Promise<number | null>;
  private exited = false;
  private exitCode: number | null = null;
  private spawnError: Error | null = null;

  constructor(private readonly file: string) {
    this.proc = spawn(
      ffmpegPath(),
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "image2pipe",
        "-avioflags",
        "direct",
        "-c:v",
        "mjpeg",
        "-framerate",
        String(FPS),
        "-i",
        "pipe:0",
        "-c:v",
        "libvpx-vp9",
        "-crf",
        "28",
        "-b:v",
        "0",
        "-g",
        "125",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-row-mt",
        "1",
        "-threads",
        "8",
        "-an",
        file,
      ],
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    this.closed = new Promise((r) => {
      this.proc.on("close", (code) => {
        this.exited = true;
        this.exitCode = code;
        r(code);
      });
      this.proc.on("error", (err) => {
        this.exited = true;
        this.spawnError = err;
        this.exitCode = -1;
        r(-1);
      });
    });
    this.proc.stdin!.on("error", () => {});
  }

  async write(jpeg: Buffer): Promise<void> {
    if (this.exited || this.proc.stdin!.destroyed || !this.proc.stdin!.writable) {
      throw new Error(
        `ffmpeg exited prematurely (${this.spawnError?.message ?? this.exitCode}) on ${this.file}`,
      );
    }
    this.frames++;
    if (!this.proc.stdin!.write(jpeg)) {
      if (this.exited) {
        throw new Error(
          `ffmpeg exited prematurely (${this.spawnError?.message ?? this.exitCode}) on ${this.file}`,
        );
      }
      let onDrain: (() => void) | undefined;
      try {
        await Promise.race([
          new Promise<void>((r) => {
            onDrain = r;
            this.proc.stdin!.once("drain", r);
          }),
          this.closed,
        ]);
      } finally {
        if (onDrain) this.proc.stdin!.off("drain", onDrain);
      }
      if (this.exited) {
        throw new Error(
          `ffmpeg exited prematurely (${this.spawnError?.message ?? this.exitCode}) on ${this.file}`,
        );
      }
    }
  }

  async close(): Promise<void> {
    if (!this.exited && !this.proc.stdin!.destroyed) {
      this.proc.stdin!.end();
    }
    const code = await this.closed;
    if (code !== 0) {
      throw new Error(`ffmpeg failed (${this.spawnError?.message ?? code}) on ${this.file}`);
    }
  }
}
