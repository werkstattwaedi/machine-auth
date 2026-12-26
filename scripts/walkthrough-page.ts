// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Turns the recordings of `npm run walkthrough` into one page (ADR-0059):
 * before and after next to each other, as a whole video and per step, or
 * only as pictures when that is all that was taken; what the reviewer said, and the domain journeys the
 * change touches. Written to `.walkthrough/<script>/page/`, to be put online as it is.
 *
 * Usage:
 *   npm run walkthrough:page -- --script pay-online --title "Pay online" [--intro "<text>"] [--journeys BIL-J4,BIL-J1]
 *
 * It reads `{before,after}` in `.walkthrough/<script>` and, when it is there,
 * the reviewer's `verdict.json`; `before` may be missing.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { DossierJourneyRecord } from "./dossier/billing-dossier-lib.ts";

const ROOT = resolve(import.meta.dirname, "..");

export interface RecordedStep {
  caption: string;
  /** Missing when only stills were taken. */
  clip?: string;
  stills: string[];
}

export interface Verdict {
  verdict: "block" | "remarks" | "ok";
  summary: string;
  findings: {
    level: "block" | "remark" | "question";
    /** Whether the change brought it in; only new problems can block. */
    isNew: boolean;
    still: string;
    what: string;
    why: string;
    rule: string | null;
  }[];
  missing: string[];
}

export interface PageInput {
  title: string;
  intro: string;
  before: RecordedStep[] | null;
  after: RecordedStep[];
  verdict: Verdict | null;
  journeys: { id: string; title: string; shots: { file: string; caption: string }[] }[];
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Both versions play one script, but it may skip a step in one of them. */
export function pairSteps(before: RecordedStep[], after: RecordedStep[]) {
  const rows: { caption: string; before?: RecordedStep; after?: RecordedStep }[] = [];
  const rest = [...before];
  for (const step of after) {
    const at = rest.findIndex((s) => s.caption === step.caption);
    if (at >= 0) {
      for (const only of rest.splice(0, at)) rows.push({ caption: only.caption, before: only });
      rows.push({ caption: step.caption, before: rest.shift(), after: step });
    } else {
      rows.push({ caption: step.caption, after: step });
    }
  }
  for (const only of rest) rows.push({ caption: only.caption, before: only });
  return rows;
}

const LEVEL = { block: "Blocks", remark: "Remark", question: "Question" };
const VERDICT = {
  block: "The reviewer found something to fix first",
  remarks: "The reviewer has remarks, nothing that blocks",
  ok: "The reviewer has nothing to add",
};

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#10201f);--ink:light-dark(#14201f,#e9f3f2);--mute:light-dark(#4c5f5d,#a5bab7);--teal:light-dark(#0c5c63,#0b4d53);--soft:light-dark(#e3f4f4,#17302f);--line:light-dark(#cfdedd,#2c4644);--red:light-dark(#b3261e,#ff9d94);--yel:#f7d154}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 Inter,system-ui,sans-serif;overflow-x:clip}
h1,h2,h3{font-family:"Roboto Slab",Georgia,serif;line-height:1.12;margin:0;text-wrap:balance}
h1{font-size:clamp(30px,5vw,46px)}h2{font-size:28px;margin-bottom:8px}h3{font-size:18px;margin-bottom:14px}
p{margin:0 0 12px;max-width:68ch}
.in{max-width:1080px;margin:auto;padding:36px 16px}
header{background:var(--teal);color:#fff}header p{margin-top:12px;font-size:17px}
.grid{display:grid;gap:16px;grid-template-columns:repeat(2,minmax(0,1fr));max-width:760px}
.grid.one{grid-template-columns:minmax(0,1fr);max-width:372px}
.wide .grid{max-width:none}.wide .grid.one{max-width:860px}
video,img{width:100%;height:auto;display:block;border-radius:8px}video{background:#1f2937}
a img{border:1px solid var(--line);margin-top:10px}
figure{margin:0}figcaption{font-weight:600;margin-bottom:8px}
button{font:600 16px Inter,sans-serif;min-height:44px;padding:0 20px;border:0;border-radius:6px;background:var(--yel);color:#14201f;margin-top:18px;cursor:pointer}
button:focus-visible,a:focus-visible{outline:3px solid #fff;outline-offset:2px;box-shadow:0 0 0 5px #14201f}
.soft{background:var(--soft)}
.step{padding:24px 0;border-top:1px solid var(--line)}
.none{color:var(--mute);border:1px dashed var(--line);border-radius:8px;padding:16px}
.finds{list-style:none;padding:0;margin:16px 0 0}
.finds li{padding:14px 0;border-top:1px solid var(--line);display:grid;grid-template-columns:120px minmax(0,1fr);gap:12px}
.lv{font-weight:600}.lv.block{color:var(--red)}small{display:block;color:var(--mute);font-size:14px}
.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:20px;margin-top:18px}
.shots figcaption{font-weight:400;font-size:14px;margin:8px 0 0}
@media(max-width:700px){.finds li{grid-template-columns:1fr;gap:2px}.wide .grid{grid-template-columns:1fr}}
dialog{border:0;padding:0;background:none;max-width:min(96vw,1300px);max-height:96vh;overflow:auto}dialog::backdrop{background:rgba(0,0,0,.8)}
dialog img{width:auto;max-width:100%;margin:auto}dialog button{position:sticky;top:8px;margin:8px;z-index:1}`;

const SCRIPT = `{
const $=i=>document.getElementById(i);
document.addEventListener('click',e=>{
  const a=e.target.closest('a[data-big]');
  if(a){e.preventDefault();$('bigimg').src=a.getAttribute('href');$('bigimg').alt=a.querySelector('img').alt;$('big').showModal()}
  else if(e.target===$('big')||e.target===$('shut'))$('big').close();
});
$('both')?.addEventListener('click',()=>{for(const v of document.querySelectorAll('header video')){v.currentTime=0;v.play().catch(()=>{})}});
}`;

const picture = (file: string, alt: string) =>
  `<a data-big href="${esc(file)}"><img loading="lazy" src="${esc(file)}" alt="${esc(alt)}"></a>`;

export function renderPage(o: PageInput, wide: boolean): string {
  const versions = (["before", "after"] as const).filter((v) => o[v]);
  const name = { before: "Before", after: "After" };
  const label = (v: "before" | "after") => (o.before ? `<figcaption>${name[v]}</figcaption>` : "");
  const grid = o.before ? "grid" : "grid one";
  const video = (src: string, what: string) =>
    `<video src="${esc(src)}" controls muted playsinline preload="metadata" aria-label="${esc(what)}"></video>`;

  const filmed = o.after.some((s) => s.clip);
  const steps = pairSteps(o.before ?? [], o.after)
    .map((row) => {
      const cells = versions.map((v) => {
        const s = row[v];
        const body = s
          ? (s.clip ? video(`${v}/${s.clip}`, `${name[v]}: ${row.caption}`) : "") +
            s.stills.map((f) => picture(`${v}/${f}`, `${name[v]}: ${row.caption}`)).join("")
          : '<div class="none">Not possible in this version</div>';
        return `<figure>${label(v)}${body}</figure>`;
      });
      return `<div class="step"><h3>${esc(row.caption)}</h3><div class="${grid}">${cells.join("")}</div></div>`;
    })
    .join("\n");

  const verdict = o.verdict
    ? `<section class="soft"><div class="in"><h2>${VERDICT[o.verdict.verdict]}</h2><p>${esc(o.verdict.summary)}</p>
<ul class="finds">${o.verdict.findings
        .map(
          (f) =>
            `<li><span class="lv ${f.level}">${LEVEL[f.level]}${f.isNew ? "" : "<small>was there before</small>"}</span>` +
            `<span>${esc(f.what)}<small>${esc(f.why)}</small></span></li>`,
        )
        .join("")}</ul>${
        o.verdict.missing.length > 0
          ? `<h3 style="margin-top:24px">Not shown</h3><ul>${o.verdict.missing.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>`
          : ""
      }</div></section>`
    : "";

  const journeys = o.journeys
    .map(
      (j) => `<section><div class="in"><h2>Domain journey ${esc(j.id)}: ${esc(j.title)}</h2>
<div class="shots">${j.shots
        .map((s) => `<figure>${picture(s.file, s.caption)}<figcaption>${esc(s.caption)}</figcaption></figure>`)
        .join("")}</div></div></section>`,
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<title>${esc(`Walkthrough: ${o.title}`)}</title>
<meta name="claude:search" content="Visual walkthrough of a change in a workshop's web app: ${
    filmed ? "video of the whole flow, a clip and screenshots per step" : "screenshots of each changed screen, before and after"
  }, and a reviewer's findings.">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto+Slab:wght@600;700&family=Inter:wght@400;600&display=swap">
<style>${CSS}</style></head><body${wide ? ' class="wide"' : ""}>
<header><div class="in"><h1>${esc(o.title)}</h1>${o.intro ? `<p>${esc(o.intro)}</p>` : ""}
${
    filmed
      ? `<div class="${grid}" style="margin-top:22px">${versions
          .map((v) => `<figure>${label(v)}${video(`${v}/video.webm`, name[v])}</figure>`)
          .join("")}</div>${o.before ? '<button id="both">Play both from the start</button>' : ""}`
      : ""
  }</div></header>
${filmed ? verdict : ""}
<section><div class="in"><h2>${filmed ? "Step by step" : "The screens"}</h2>${steps}</div></section>
${filmed ? "" : verdict}
${journeys}
<dialog id="big" aria-label="Screen, large"><button id="shut">Close</button><img id="bigimg" alt=""></dialog>
<script>${SCRIPT}</script></body></html>
`;
}

function journeysById(ids: string[], out: string): PageInput["journeys"] {
  const root = join(ROOT, ".dossier");
  const found = new Map<string, PageInput["journeys"][number]>();
  for (const domain of existsSync(root) ? readdirSync(root) : []) {
    const dir = join(root, domain);
    const suites = existsSync(join(dir, "assets")) ? readdirSync(dir).filter((f) => f.endsWith("-journeys.json")) : [];
    for (const suite of suites) {
      const journeys = JSON.parse(readFileSync(join(dir, suite), "utf8")) as DossierJourneyRecord[];
      for (const j of journeys) {
        if (!ids.includes(j.id)) continue;
        const shots = [
          ...j.steps.map((s) => ({ file: s.imageFile, caption: s.title })),
          ...j.deliverables.flatMap((d) => d.pdfPageFiles.map((file) => ({ file, caption: d.label }))),
        ].map(({ file, caption }) => {
          const target = `journeys/${domain}/${file}`;
          cpSync(join(dir, file), join(out, target), { recursive: true });
          return { file: target, caption };
        });
        const seen = found.get(j.id);
        if (seen) seen.shots.push(...shots);
        else found.set(j.id, { id: j.id, title: j.title, shots });
      }
    }
  }
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new Error(`no recording of ${missing.join(", ")} in .dossier: run its leg first (npx tsx scripts/run-dossier-leg.ts --leg <leg>)`);
  }
  return ids.map((id) => found.get(id)!);
}

function main(): void {
  const { values } = parseArgs({
    options: {
      script: { type: "string" },
      title: { type: "string" },
      intro: { type: "string", default: "" },
      journeys: { type: "string", default: "" },
    },
    strict: true,
  });
  if (!values.title || !values.script || !/^[\w-]+$/.test(values.script)) {
    console.error('Usage: npm run walkthrough:page -- --script <name> --title "<what changed>" [--intro "<text>"] [--journeys BIL-J4]');
    process.exit(2);
  }
  const dir = join(ROOT, ".walkthrough", values.script);
  const out = join(dir, "page");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const read = (version: "before" | "after"): RecordedStep[] | null => {
    const from = join(dir, version);
    if (!existsSync(join(from, "steps.json"))) return null;
    for (const f of ["video.webm", "clips", "stills"]) {
      if (existsSync(join(from, f))) cpSync(join(from, f), join(out, version, f), { recursive: true });
    }
    return JSON.parse(readFileSync(join(from, "steps.json"), "utf8")) as RecordedStep[];
  };
  const before = read("before");
  const after = read("after");
  if (!after) throw new Error("nothing recorded: run `npm run walkthrough` first");
  if (before && !before[0]?.clip !== !after[0]?.clip) {
    throw new Error("one version was recorded with --stills and the other without: record both the same way");
  }
  const verdictFile = join(dir, "verdict.json");
  const html = renderPage(
    {
      title: values.title,
      intro: values.intro,
      before,
      after,
      verdict: existsSync(verdictFile) ? (JSON.parse(readFileSync(verdictFile, "utf8")) as Verdict) : null,
      journeys: journeysById(values.journeys.split(",").filter(Boolean), out),
    },
    pngWidth(join(out, "after", after.flatMap((s) => s.stills)[0] ?? "")) > 1200,
  );
  writeFileSync(join(out, "index.html"), html);
  console.log(join(out, "index.html"));
}

/** From the header; a desktop recording needs more room on the page. */
function pngWidth(file: string): number {
  return file.endsWith(".png") ? readFileSync(file).readUInt32BE(16) : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
