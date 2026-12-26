// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Records a walkthrough (ADR-0059): one clip per step, the same steps joined
 * in one video, and clean stills. Used by the throwaway
 * `web/apps/<app>/e2e/*.walkthrough.ts` scripts that `npm run walkthrough`
 * plays; how to write one is in `.agents/skills/walkthrough/SKILL.md`.
 *
 * It takes the frames of Playwright's screencast and puts the video together
 * itself, because the ffmpeg that comes with Playwright can only encode:
 * captions stand above the screen and never cover it, a ring marks each tap,
 * waits are sped up, and nothing is ever drawn on the page, so the stills
 * show what the person sees.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Browser, Locator, Page } from "@playwright/test";
import { timeline, type SpeedChange } from "./timeline.ts";

const FPS = 25;
/**
 * So long without a new frame, and the screen is done changing: data that
 * loads in steps would otherwise be stretched half loaded.
 */
const QUIET_MS = 300;
const STRETCHED_MS = 80;
/** The ring around a tap, in the video; it grows in steps, so few frames are drawn. */
const RING_MS = 960;
const RING_STEP_MS = 120;

interface Frame {
  t: number;
  data: string;
  type: "jpeg" | "png";
}

interface Step {
  t: number;
  caption: string;
  clip: string;
  stills: string[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

export class Recorder {
  private readonly out: string;
  private readonly stillsOnly: boolean;
  private readonly view: { width: number; height: number };
  private readonly frames: Frame[] = [];
  private readonly taps: { t: number; x: number; y: number }[] = [];
  private readonly speeds: SpeedChange[] = [];
  private readonly steps: Step[] = [];
  private speed = 1;
  private stillCount = 0;
  private lastFrame = 0;
  /** While a PDF is shown: what the page behind it looks like by now. */
  private behind: Frame | null = null;

  private constructor(private readonly page: Page, private readonly browser: Browser) {
    const out = process.env.WALKTHROUGH_OUT;
    if (!out) throw new Error("WALKTHROUGH_OUT is not set: start the script with `npm run walkthrough`");
    this.out = out;
    this.stillsOnly = process.env.WALKTHROUGH_STILLS === "1";
    const view = page.viewportSize();
    if (!view) throw new Error("the page has no viewport");
    this.view = view;
    for (const dir of ["stills", "clips"]) mkdirSync(join(out, dir), { recursive: true });
  }

  /** Call it once signing in and seeding are done and the first screen is up. */
  static async start(page: Page, browser: Browser): Promise<Recorder> {
    const rec = new Recorder(page, browser);
    if (!rec.stillsOnly) {
      await page.screencast.start({
        size: { width: rec.view.width * 2, height: rec.view.height * 2 },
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
        if (Date.now() > deadline) throw new Error("the screencast delivered no frame");
        await sleep(20);
      }
    }
    return rec;
  }

  /**
   * One step of the walkthrough, one clip. The caption says what the person
   * does, in neutral words: the reviewer reads it too.
   */
  async step(caption: string, act: () => Promise<void>): Promise<void> {
    this.leavePdf();
    const n = String(this.steps.length + 1).padStart(2, "0");
    this.steps.push({ t: Date.now(), caption, clip: `clips/${n}-${slug(caption)}.webm`, stills: [] });
    this.setSpeed(1);
    await this.pause(700);
    await act();
    await this.pause(2200);
  }

  /**
   * Time for the viewer to look, `ms` of the video. As long as something
   * changes it is recorded at its own speed; the rest is a short moment,
   * stretched.
   */
  async pause(ms: number): Promise<void> {
    if (this.stillsOnly) return;
    const from = Date.now();
    while (Date.now() - from < ms && Date.now() - Math.max(from, this.lastFrame) < QUIET_MS) await sleep(20);
    const left = ms - (Date.now() - from);
    if (left <= 0) return;
    const before = this.speed;
    this.setSpeed(1);
    const stretch = this.speeds.at(-1)!;
    await sleep(Math.min(left, STRETCHED_MS));
    // By the time it really took: on a busy machine a sleep runs over, and
    // every millisecond of that would be stretched too.
    stretch.v = Math.min(1, (Date.now() - stretch.t) / left);
    this.setSpeed(before);
  }

  async tap(target: Locator): Promise<void> {
    this.leavePdf();
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error("the thing to tap is not on the screen");
    this.taps.push({ t: Date.now(), x: box.x + box.width / 2, y: box.y + box.height / 2 });
    await this.pause(700);
    await target.click();
  }

  /** A real wait, played faster; the video says so. */
  async fast(times: number, wait: () => Promise<unknown>): Promise<void> {
    this.leavePdf();
    this.setSpeed(times);
    try {
      await wait();
    } finally {
      this.setSpeed(1);
    }
  }

  /** The viewport as the person sees it; `scrolled` adds the end of the page. */
  async still(name: string, opts: { scrolled?: boolean } = {}): Promise<void> {
    this.leavePdf();
    const before = this.speed;
    // Cut the time it takes out of the video.
    this.setSpeed(Infinity);
    await this.shoot(name);
    if (opts.scrolled) {
      const top = await this.page.evaluate(() => {
        const el = document.scrollingElement!;
        const was = el.scrollTop;
        el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
        return Math.abs(el.scrollTop - was) > 8 ? was : null;
      });
      if (top !== null) {
        await sleep(250);
        await this.shoot(`${name}-scrolled`);
        await this.page.evaluate((y) => {
          document.scrollingElement!.scrollTo({ top: y, behavior: "instant" });
        }, top);
        await sleep(300);
      }
    }
    this.setSpeed(before);
  }

  /**
   * Shows the pages of a PDF the functions wrote to Storage, until the next
   * step, tap, still or sped-up wait. Do anything else in a new step.
   */
  async pdf(storagePath: string): Promise<void> {
    this.setSpeed(Infinity);
    // Loaded here: it needs the emulators, which a plain screen doesn't.
    const { downloadStoragePdf, renderPdfBufferToPngFiles } = await import(
      "../dossier/billing-dossier-lib.ts"
    );
    mkdirSync(join(this.out, "assets"), { recursive: true });
    const files = await renderPdfBufferToPngFiles(await downloadStoragePdf(storagePath), this.out, "pdf");
    const pages = files.map((file) => {
      const png = readFileSync(join(this.out, file));
      const still = this.nextStill("pdf");
      writeFileSync(join(this.out, still), png);
      return png;
    });
    rmSync(join(this.out, "assets"), { recursive: true, force: true });
    this.setSpeed(1);
    this.behind ??= this.frames.at(-1) ?? null;
    for (const png of pages) {
      this.frames.push({ t: Date.now(), data: png.toString("base64"), type: "png" });
      await this.pause(2500);
    }
  }

  async finish(): Promise<void> {
    const end = Date.now();
    writeFileSync(
      join(this.out, "steps.json"),
      JSON.stringify(this.steps.map(({ caption, clip, stills }) =>
        this.stillsOnly ? { caption, stills } : { caption, clip, stills },
      ), null, 2) + "\n",
    );
    if (this.stillsOnly) return;
    await this.page.screencast.stop();
    await this.encode(end);
  }

  private leavePdf(): void {
    if (!this.behind) return;
    this.frames.push({ ...this.behind, t: Date.now() });
    this.behind = null;
  }

  private setSpeed(v: number): void {
    this.speed = v;
    this.speeds.push({ t: Date.now(), v });
  }

  private nextStill(name: string): string {
    const step = this.steps.at(-1);
    if (!step) throw new Error("take stills inside a step");
    const file = `stills/${String(++this.stillCount).padStart(2, "0")}-${slug(name)}.png`;
    step.stills.push(file);
    return file;
  }

  private async shoot(name: string): Promise<void> {
    await this.settled(3000);
    await this.page.screenshot({ path: join(this.out, this.nextStill(name)), scale: "device", caret: "hide" });
  }

  /**
   * Waits for a menu that is still sliding in or a check that is still being
   * drawn; not for the endless ones, like a spinner.
   */
  private async settled(atMost: number): Promise<void> {
    await this.page.evaluate(async (ms) => {
      const ending = document
        .getAnimations()
        .filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming().endTime ?? 0)));
      await Promise.race([
        Promise.allSettled(ending.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, ms)),
      ]);
    }, atMost);
  }

  private async encode(end: number): Promise<void> {
    const phone = this.view.width < 600;
    const width = phone ? 720 : this.view.width - (this.view.width % 2);
    const head = phone ? 200 : 110;
    const screen = Math.round((this.view.height * width) / this.view.width / 2) * 2;
    const context = await this.browser.newContext({
      viewport: { width, height: head + screen },
      deviceScaleFactor: 1,
    });
    const studio = await context.newPage();
    await studio.setContent(`<canvas id="c" width="${width}" height="${head + screen}"></canvas>`);

    const all = new Encoder(join(this.out, "video.webm"));
    let clip: Encoder | null = null;
    let clipStep: Step | null = null;
    let drawn = "";
    let sent = -1;
    let jpeg = Buffer.alloc(0);
    let ringOf: object | undefined;
    let ringSince = 0;
    // They finish beside the next one: nothing waits for a clip.
    const closing: Promise<void>[] = [];
    const close = (e: Encoder) => {
      const closed = e.close();
      // Reported at the end, by the one who waits for all of them.
      closed.catch(() => {});
      closing.push(closed);
    };
    try {
      for (const { t, v } of timeline(this.speeds, end, FPS)) {
        const step = this.steps.findLast((s) => s.t <= t);
        if (!step) continue;
        if (step !== clipStep) {
          if (clip) close(clip);
          clip = new Encoder(join(this.out, step.clip));
          clipStep = step;
        }
        const index = Math.max(this.frames.findLastIndex((f) => f.t <= t), 0);
        const tap = this.taps.findLast((x) => x.t <= t);
        if (tap !== ringOf) {
          ringOf = tap;
          ringSince = all.frames;
        }
        const age = Math.floor(((all.frames - ringSince) * 1000) / FPS / RING_STEP_MS) * RING_STEP_MS;
        const ring = tap && age < RING_MS ? { x: tap.x, y: tap.y, age } : null;
        const badge = v > 1 ? `${v}× speed` : "";
        const key = [index, step.t, badge, ring?.age].join("|");
        if (key !== drawn) {
          const frame = this.frames[index];
          const url = await studio.evaluate(draw, {
            data: index !== sent ? frame.data : null,
            type: frame.type,
            caption: step.caption,
            badge,
            ring,
            width,
            head,
            screen,
            scale: width / this.view.width,
            phone,
          });
          jpeg = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
          sent = index;
          drawn = key;
        }
        await all.write(jpeg);
        await clip!.write(jpeg);
      }
    } finally {
      if (clip) close(clip);
      await Promise.all([...closing, all.close()]);
      await context.close();
    }
    console.log(`Walkthrough: ${this.steps.length} steps, ${(all.frames / FPS).toFixed(0)} s, in ${this.out}`);
  }
}

/** Runs in the browser: one video frame. */
async function draw(o: {
  data: string | null;
  type: string;
  caption: string;
  badge: string;
  ring: { x: number; y: number; age: number } | null;
  width: number;
  head: number;
  screen: number;
  scale: number;
  phone: boolean;
}): Promise<string> {
  const s = window as unknown as { img: ImageBitmap; isPage: boolean };
  if (o.data) {
    s.img = await createImageBitmap(await (await fetch(`data:image/${o.type};base64,${o.data}`)).blob());
    s.isPage = o.type === "png";
  }
  const c = document.getElementById("c") as HTMLCanvasElement;
  const g = c.getContext("2d")!;
  g.fillStyle = "#d4d7dc";
  g.fillRect(0, o.head, o.width, o.screen);
  if (s.isPage) {
    const k = Math.min((o.width - 40) / s.img.width, (o.screen - 40) / s.img.height);
    g.drawImage(s.img, (o.width - s.img.width * k) / 2, o.head + 20, s.img.width * k, s.img.height * k);
  } else {
    g.drawImage(s.img, 0, o.head, o.width, o.screen);
  }
  g.fillStyle = "#1f2937";
  g.fillRect(0, 0, o.width, o.head);
  const size = o.phone ? 31 : 24;
  g.fillStyle = "#fff";
  g.font = `500 ${size}px system-ui, sans-serif`;
  g.textBaseline = "top";
  const lines = [""];
  for (const word of o.caption.split(" ")) {
    const longer = `${lines.at(-1)} ${word}`.trim();
    if (g.measureText(longer).width > o.width - 56) lines.push(word);
    else lines[lines.length - 1] = longer;
  }
  lines.forEach((l, i) => g.fillText(l, 28, 20 + i * size * 1.3));
  g.font = `600 ${o.phone ? 25 : 18}px system-ui, sans-serif`;
  g.fillStyle = "#fcd34d";
  g.fillText(o.badge, 28, o.head - (o.phone ? 38 : 28));
  if (o.ring) {
    const r = (o.phone ? 34 : 24) + (o.ring.age / 1000) * 26;
    g.globalAlpha = o.ring.age > 700 ? 1 - (o.ring.age - 700) / 300 : 1;
    g.beginPath();
    g.arc(o.ring.x * o.scale, o.head + o.ring.y * o.scale, r, 0, 7);
    g.fillStyle = "rgba(220,38,38,.28)";
    g.fill();
    g.lineWidth = 6;
    g.strokeStyle = "#dc2626";
    g.stroke();
    g.globalAlpha = 1;
  }
  return c.toDataURL("image/jpeg", 0.93);
}

/** Playwright's own ffmpeg: it can turn JPEGs into WebM and little else. */
function ffmpegPath(): string {
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
  const name = process.platform === "darwin" ? "ffmpeg-mac" : "ffmpeg-linux";
  const found = (existsSync(cache) ? readdirSync(cache) : [])
    .filter((d) => d.startsWith("ffmpeg"))
    .sort()
    .reverse()
    .map((d) => join(cache, d, name))
    .find(existsSync);
  if (!found) throw new Error("Playwright's ffmpeg is missing: run `npx playwright install ffmpeg`");
  return found;
}

class Encoder {
  frames = 0;
  private readonly proc: ChildProcess;
  private readonly closed: Promise<number | null>;

  constructor(private readonly file: string) {
    this.proc = spawn(
      ffmpegPath(),
      [
        "-y", "-loglevel", "error",
        "-f", "image2pipe", "-avioflags", "direct", "-c:v", "mjpeg", "-framerate", String(FPS), "-i", "pipe:0",
        "-c:v", "libvpx-vp9", "-crf", "28", "-b:v", "0", "-g", "125",
        "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-threads", "8", "-an", file,
      ],
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    this.closed = new Promise((r) => {
      this.proc.on("close", r);
      this.proc.on("error", () => r(-1));
    });
    // A dead ffmpeg is reported by close(), with its exit code.
    this.proc.stdin!.on("error", () => {});
  }

  async write(jpeg: Buffer): Promise<void> {
    this.frames++;
    if (!this.proc.stdin!.write(jpeg)) {
      await Promise.race([new Promise((r) => this.proc.stdin!.once("drain", r)), this.closed]);
    }
  }

  async close(): Promise<void> {
    this.proc.stdin!.end();
    const code = await this.closed;
    if (code !== 0) throw new Error(`ffmpeg failed (${code}) on ${this.file}`);
  }
}
