// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The release report (`npm run dossier:compile`): one self-contained page for
 * the person who decides about a deploy. What changed and what was flagged is
 * in the open; journeys that went fine are folded to a line.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StepZeroRecording } from "./render-html.ts";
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
  renderPill,
  renderShot,
  renderVerdict,
  VERDICT_TONE,
  type AttentionSource,
  type Shot,
  type Tone,
} from "./report-parts.ts";
import { escapeHtml, renderReportPage } from "./report-theme.ts";
import type {
  DossierBillArtifact,
  DossierDomainVerdict,
  DossierJourneyRecord,
  DossierVerdictLevel,
  InvariantResult,
  LeftOutChange,
  ReleaseWalkthroughEntry,
  ReleaseWalkthroughSummary,
} from "./types.ts";

export interface ReleaseDomainInput {
  domainId: string;
  title: string;
  charterPath: string;
  /** Folder of the recording. */
  dir: string;
  /** Empty when the domain was not recorded. */
  journeys: DossierJourneyRecord[];
  verdict: DossierDomainVerdict | null;
  /** The verdict is about the reported commit and not older than the recording. */
  verdictCurrent: boolean;
  verdictOutdated: boolean;
  invariants: InvariantResult | null;
  invariantsCurrent: boolean;
}

export interface ReleaseReportInput {
  commit: string;
  /** Every registered domain, recorded or not. */
  domains: ReleaseDomainInput[];
  stepZero: StepZeroRecording | null;
  stepZeroCurrent: boolean;
  /** `.dossier/changes/` exists, even if nothing usable is in it. */
  changesFolder: boolean;
  releaseSummary: ReleaseWalkthroughSummary | null;
  /** The list of changes was made for the reported commit. */
  releaseSummaryCurrent: boolean;
  leftOut: LeftOutChange[];
}

/** Phone screens are recorded at 390 CSS pixels, at most three times enlarged. */
function isPhonePicture(png: Buffer): boolean {
  if (png.length < 24) return false;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width <= 1200 && height > width * 1.3;
}

/** Embeds a picture of the recording; `undefined` when its file is missing. */
function embed(dir: string, rel: string, caption: string): Shot | undefined {
  const path = join(dir, rel);
  if (!existsSync(path)) return undefined;
  const png = readFileSync(path);
  return {
    rel,
    src: `data:image/png;base64,${png.toString("base64")}`,
    caption,
    narrow: isPhonePicture(png),
  };
}

function embedVideo(dir: string, rel: string, name: string): string {
  const path = join(dir, rel);
  if (!existsSync(path)) return "";
  return `<video src="data:video/webm;base64,${readFileSync(path).toString("base64")}" controls muted playsinline aria-label="${escapeHtml(name)}"></video>`;
}

function renderDocs(dir: string, deliverables: DossierBillArtifact[]): string {
  return deliverables
    .map((d) =>
      renderDeliverable(
        d,
        deliverableShots(d, (rel, caption) => embed(dir, rel, caption)),
      ),
    )
    .join("");
}

function renderPrLink(number: number, url?: string, title = ""): string {
  const href =
    url && url.startsWith("https://github.com/")
      ? url
      : `https://github.com/werkstattwaedi/machine-auth/pull/${number}`;
  return `<a href="${escapeHtml(href)}">#${number}${title ? ` ${escapeHtml(title)}` : ""}</a>`;
}

function stepZeroSteps(input: ReleaseReportInput) {
  return input.stepZero?.manifest.steps ?? [];
}

/** Changes nobody recorded and nobody explained. */
function missingChanges(input: ReleaseReportInput): ReleaseWalkthroughEntry[] {
  const known = new Set([...(input.stepZero?.prs ?? []), ...input.leftOut.map((l) => l.number)]);
  return (input.releaseSummary?.entries ?? []).filter(
    (e) => e.needsReleaseWalk && !known.has(e.number),
  );
}

function currentVerdicts(input: ReleaseReportInput): DossierDomainVerdict[] {
  return [
    input.stepZeroCurrent ? input.stepZero?.verdict : null,
    ...input.domains.map((d) => (d.verdictCurrent ? d.verdict : null)),
  ].filter((v) => v != null);
}

/** What keeps this report from being an answer. */
function findGaps(input: ReleaseReportInput): string[] {
  const gaps: string[] = [];
  const missing = missingChanges(input);
  if (missing.length > 0) {
    gaps.push(
      `${plural(missing.length, "change")} on the screens not recorded: ${missing.map((e) => `#${e.number}`).join(", ")}.`,
    );
  }
  if (input.releaseSummary && !input.releaseSummaryCurrent) {
    gaps.push(`The list of changes was made for ${input.releaseSummary.commit}.`);
  }
  if (!input.releaseSummary) {
    gaps.push("Nobody checked what changed on the screens since the last deploy.");
  }
  if (stepZeroSteps(input).length === 0) {
    if (input.changesFolder) gaps.push("The recording of the changes has no steps.");
  } else {
    const { verdict, verdictOutdated, mediaDir, manifest } = input.stepZero!;
    if (!input.stepZeroCurrent) gaps.push(reviewGap("The changes", verdict, verdictOutdated));
    gaps.push(
      ...pictureGap("The changes", mediaDir, [
        ...manifest.steps.flatMap((s) => s.stills),
        ...manifest.steps.flatMap((s) => (s.deliverables ?? []).flatMap((d) => d.pdfPageFiles)),
      ]),
    );
  }
  for (const d of input.domains) {
    if (d.journeys.length === 0) gaps.push(`${d.title}: journeys not recorded.`);
    else if (!d.verdictCurrent) gaps.push(reviewGap(d.title, d.verdict, d.verdictOutdated));
    else {
      const reviewed = new Set((d.verdict?.journeyResults ?? []).map((r) => r.id));
      const open = d.journeys.filter((j) => !reviewed.has(j.id)).map((j) => j.id);
      if (open.length > 0) gaps.push(`${d.title}, ${open.join(", ")}: Not reviewed.`);
    }
    gaps.push(
      ...pictureGap(d.title, d.dir, [
        ...d.journeys.flatMap((j) => j.steps.map((s) => s.imageFile)),
        ...d.journeys.flatMap((j) => j.deliverables.flatMap((doc) => doc.pdfPageFiles)),
      ]),
    );
    if (!d.invariants) gaps.push(`${d.title}: Tests not run.`);
    else if (!d.invariantsCurrent) {
      gaps.push(`${d.title}: Tests not run at this commit, only at ${d.invariants.commit}.`);
    }
  }
  return gaps;
}

function pictureGap(what: string, dir: string, files: string[]): string[] {
  const missing = files.filter((rel) => !existsSync(join(dir, rel)));
  return missing.length > 0
    ? [`${what}: ${plural(missing.length, "picture")} missing: ${missing.join(", ")}.`]
    : [];
}

function reviewGap(what: string, verdict: DossierDomainVerdict | null, outdated: boolean): string {
  if (verdict && outdated) return `${what}: Not reviewed since it was recorded again.`;
  return verdict
    ? `${what}: Not reviewed at this commit, only at ${verdict.commit}.`
    : `${what}: Not reviewed.`;
}

function testsLabel(domains: ReleaseDomainInput[]): string {
  const current = domains.filter((d) => d.invariants && d.invariantsCurrent);
  if (current.some((d) => !d.invariants!.passed)) return "Tests failed";
  if (current.length === 0) return "Tests not run";
  if (current.length < domains.length) return `Tests run for ${current.length} of ${domains.length} domains`;
  return "Tests passed";
}

export interface ReleaseStatus {
  label: DossierVerdictLevel | "Not complete";
  tone: Tone;
  gaps: string[];
}

/** The answer of the report. Never better than any single result it shows. */
export function assessRelease(input: ReleaseReportInput): ReleaseStatus {
  const gaps = findGaps(input);
  const label = overallVerdict(currentVerdicts(input));
  if (testsLabel(input.domains) === "Tests failed" || label === "NOT OK") {
    return { label: "NOT OK", tone: "bad", gaps };
  }
  if (gaps.length > 0) return { label: "Not complete", tone: "open", gaps };
  return { label, tone: VERDICT_TONE[label], gaps };
}

function renderChanges(input: ReleaseReportInput, stepShots: Shot[][]): string {
  const steps = stepZeroSteps(input);
  const entries = input.releaseSummary?.entries ?? [];
  const byNumber = new Map(entries.map((e) => [e.number, e]));
  const missing = missingChanges(input);
  const missingHtml =
    missing.length > 0
      ? `<p>${steps.length > 0 ? "Not shown in this recording:" : "Changed, but not recorded:"}</p><ul class="plain">${missing
          .map((e) => `<li>${renderPrLink(e.number, e.url, e.title)}</li>`)
          .join("")}</ul>`
      : "";
  const leftOutHtml =
    input.leftOut.length > 0
      ? `<p>Left out on purpose:</p><ul class="plain">${input.leftOut
          .map(
            (l) =>
              `<li>${renderPrLink(l.number, byNumber.get(l.number)?.url, byNumber.get(l.number)?.title)}: ${escapeHtml(l.reason)}</li>`,
          )
          .join("")}</ul>`
      : "";

  let body: string;
  if (steps.length > 0) {
    const { mediaDir, manifest } = input.stepZero!;
    const video = manifest.filmed
      ? embedVideo(mediaDir, "video.webm", "All changes of this release")
      : "";
    const items = steps.map((s, i) => {
      const prs = (s.prs ?? []).map((n) => renderPrLink(n, byNumber.get(n)?.url)).join(" ");
      return `<div class="step"><h3>${escapeHtml(s.caption)}</h3>${prs ? `<p class="mute">${prs}</p>` : ""}${renderShots(
        stepShots[i],
      )}${renderDocs(mediaDir, s.deliverables ?? [])}</div>`;
    });
    body = video + items.join("\n");
  } else if (missing.length > 0 || input.changesFolder || !input.releaseSummary) {
    body = missing.length > 0 ? "" : "<p>No recording.</p>";
  } else {
    body = input.leftOut.length > 0 ? "" : "<p>Nothing changed on the screens.</p>";
  }
  return `<section><h2>What changed</h2>${body}${missingHtml}${leftOutHtml}</section>`;
}

function renderShots(shots: Shot[], captionOf?: (shot: Shot, index: number) => string): string {
  if (shots.length === 0) return "";
  const narrow = shots.every((s) => s.narrow);
  return `<div class="shots${narrow ? " narrow" : ""}">${shots
    .map(
      (s, i) =>
        `<figure>${captionOf ? `<figcaption>${captionOf(s, i)}</figcaption>` : ""}${renderShot(s)}</figure>`,
    )
    .join("")}</div>`;
}

function renderJourney(d: ReleaseDomainInput, j: DossierJourneyRecord): string {
  const verdict = d.verdictCurrent ? d.verdict : null;
  const result = verdict?.journeyResults?.find((r) => r.id === j.id);
  const flagged = verdict?.findings.some((f) => f.journeyId === j.id) ?? false;
  const [label, tone]: [string, Tone] =
    result?.result === "FAIL"
      ? ["Fail", "bad"]
      : result?.result === "REMARK" || flagged
        ? ["Remark", "remark"]
        : result
          ? ["OK", "ok"]
          : ["Not reviewed", "open"];
  const open = tone === "bad" || tone === "remark";
  // A step whose picture is missing keeps its place, so that the gap is seen.
  const steps = j.steps
    .map((s) => {
      const shot = embed(d.dir, s.imageFile, s.title);
      return `<figure><figcaption><b>${s.index}. ${escapeHtml(s.title)}</b>${escapeHtml(s.caption)}</figcaption>${
        shot ? renderShot(shot) : '<div class="none">Picture missing</div>'
      }</figure>`;
    })
    .join("");
  return `<details class="journey" id="${escapeHtml(j.id)}"${open ? " open" : ""}><summary>${renderPill(label, tone)}${escapeHtml(
    `${j.id}  ${j.title}`,
  )}</summary><div>${result?.note ? `<p>${escapeHtml(result.note)}</p>` : ""}<p class="mute">${escapeHtml(
    `${j.actorAndChannel}. ${j.summary}`,
  )}</p>${j.videoFile ? embedVideo(d.dir, j.videoFile, j.title) : ""}<div class="shots">${steps}</div>${renderDocs(
    d.dir,
    j.deliverables,
  )}${
    j.invariantsCovered.length > 0
      ? `<p class="mute">Covers ${escapeHtml(j.invariantsCovered.join(", "))}</p>`
      : ""
  }</div></details>`;
}

function renderPrEntry(e: ReleaseWalkthroughEntry): string {
  const w = e.walkthrough;
  const text = !w
    ? `No walkthrough section. Files: ${e.uiFiles.join(", ")}`
    : w.kind === "none"
      ? `Nothing looks different: ${w.reason}`
      : w.text;
  return `<li>${renderPrLink(e.number, e.url, e.title)}<div class="prose">${escapeHtml(text)}</div></li>`;
}

function renderDetails(input: ReleaseReportInput): string {
  const reviews = [
    ...(input.stepZero ? [{ title: "Changes", verdict: input.stepZero.verdict }] : []),
    ...input.domains.map((d) => ({ title: d.title, verdict: d.verdict })),
  ].flatMap(({ title, verdict }) =>
    verdict
      ? [`${title}: reviewed ${verdict.auditedAt} at ${verdict.commit}, ${verdict.verdict}`]
      : [],
  );
  const tests = input.domains.flatMap((d) =>
    d.invariants
      ? [
          `${d.title}: tests ${d.invariants.passed ? "passed" : "failed"} ${d.invariants.finishedAt} at ${d.invariants.commit}, ${Math.round(d.invariants.durationMs / 1000)} s`,
        ]
      : [],
  );
  const charters = input.domains.map((d) => `${d.title}: ${d.charterPath}`);
  const entries = input.releaseSummary?.entries ?? [];
  return `<section class="more"><details><summary>Details</summary><div><p>Commit <code>${escapeHtml(input.commit)}</code>${
    input.releaseSummary ? `, compared with <code>${escapeHtml(input.releaseSummary.sinceRef)}</code>` : ""
  }</p><ul class="plain">${[...reviews, ...tests, ...charters].map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>${
    entries.length > 0
      ? `<h3>Pull requests in this release</h3><ul class="plain">${entries.map(renderPrEntry).join("")}</ul>`
      : ""
  }</div></details></section>`;
}

export function buildReleaseReportHtml(input: ReleaseReportInput): string {
  const zero = input.stepZero;
  const stepShots = stepZeroSteps(input).map((s) =>
    s.stills.flatMap((rel) => embed(zero!.mediaDir, rel, s.caption) ?? []),
  );

  const sources: AttentionSource[] = [];
  if (zero?.verdict && input.stepZeroCurrent) {
    const docShots = zero.manifest.steps.flatMap((s) =>
      (s.deliverables ?? []).flatMap((d) =>
        locatableShots(d, (rel, caption) => embed(zero.mediaDir, rel, caption)),
      ),
    );
    sources.push({
      label: "What changed",
      verdict: zero.verdict,
      shots: [...stepShots.flat(), ...docShots],
    });
  }
  for (const d of input.domains) {
    if (!d.verdict || !d.verdictCurrent) continue;
    const shots = d.journeys.flatMap((j) => [
      ...j.steps.flatMap((s) => {
        const shot = embed(d.dir, s.imageFile, s.title);
        return shot ? [{ ...shot, aliases: s.stillFile ? [s.stillFile] : [] }] : [];
      }),
      ...j.deliverables.flatMap((doc) =>
        locatableShots(doc, (rel, caption) => embed(d.dir, rel, caption)),
      ),
    ]);
    sources.push({ label: d.title, verdict: d.verdict, shots });
  }

  const status = assessRelease(input);
  const findings = sources.flatMap((s) => s.verdict.findings);
  const blocking = findings.filter(isBlocking).length;
  const tests = testsLabel(input.domains);
  const changes = (input.releaseSummary?.entries ?? []).filter((e) => e.needsReleaseWalk).length;
  const target = /^deploy\/(prod|staging)\//.exec(input.releaseSummary?.sinceRef ?? "")?.[1];
  const targetName = target === "prod" ? "production" : target;

  const title = `Release ${input.commit}${targetName ? ` → ${targetName}` : ""}`;
  const header = `<h1>${escapeHtml(title)}</h1>
${renderVerdict(status.label, status.tone)}
${renderCounts([
  ...(blocking > 0 ? [plural(blocking, "blocking finding")] : []),
  ...(sources.length > 0 ? [plural(findings.length - blocking, "remark")] : []),
  ...(input.releaseSummary ? [plural(changes, "change")] : []),
  plural(input.domains.reduce((n, d) => n + d.journeys.length, 0), "journey"),
  tests,
])}`;

  const failed = input.domains
    .filter((d) => d.invariants && d.invariantsCurrent && !d.invariants.passed)
    .map((d) => `${d.title}: Tests failed.`);
  const main = [
    renderAttention(sources, [...failed, ...status.gaps]),
    renderChanges(input, stepShots),
    `<section><h2>Routine journeys</h2>${input.domains
      .map(
        (d) =>
          `<div class="domain"><h3>${escapeHtml(d.title)}${d.journeys.length === 0 ? ": not recorded" : ""}</h3><div>${d.journeys
            .map((j) => renderJourney(d, j))
            .join("")}</div></div>`,
      )
      .join("")}</section>`,
    renderNotCovered(
      sources.flatMap((s) => s.verdict.notCovered ?? []),
      sources.length === input.domains.length + (stepZeroSteps(input).length > 0 ? 1 : 0),
    ),
    renderDetails(input),
  ].join("\n");

  return renderReportPage({ title, header, main });
}
