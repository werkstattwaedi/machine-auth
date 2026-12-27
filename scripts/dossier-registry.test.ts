// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { compileReleaseDossier } from "./compile-release-dossier.ts";
import { outcomeOf, readInvariantResults, recordInvariantResult } from "./dossier/invariants.ts";
import { DOSSIER_DOMAINS, findDossierDomain } from "./dossier/registry.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("every registered dossier domain points to an existing charter and valid apps/invariant script", () => {
  assert.ok(DOSSIER_DOMAINS.length >= 1);
  const ids = new Set<string>();
  const prefixes = new Set<string>();
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf-8")) as {
    scripts?: Record<string, string>;
  };

  for (const domain of DOSSIER_DOMAINS) {
    assert.ok(!ids.has(domain.domainId), `Duplicate domainId ${domain.domainId}`);
    ids.add(domain.domainId);
    assert.ok(!prefixes.has(domain.codePrefix), `Duplicate codePrefix ${domain.codePrefix}`);
    prefixes.add(domain.codePrefix);
    assert.equal(findDossierDomain(domain.domainId)?.domainId, domain.domainId);
    assert.ok(
      existsSync(resolve(ROOT, domain.charterPath)),
      `Missing charter ${domain.charterPath}`,
    );
    assert.ok(
      pkg.scripts?.[domain.invariantScript],
      `Missing npm script "${domain.invariantScript}" in package.json`,
    );
    assert.ok(domain.apps.length >= 1);
    for (const app of domain.apps) {
      assert.ok(
        existsSync(resolve(ROOT, "web/apps", app, "package.json")),
        `Missing app workspace web/apps/${app}`,
      );
    }
  }
  assert.equal(findDossierDomain("nonexistent"), undefined);
});

test("compileReleaseDossier reads journeys.json + release-walkthroughs.json and gates verified-head.json on matching commit", () => {
  const tmp = mkdtempSync(join(tmpdir(), "dossier-compile-test-"));
  try {
    const billingDir = join(tmp, "billing");
    mkdirSync(join(billingDir, "assets"), { recursive: true });
    writeFileSync(
      join(billingDir, "journeys.json"),
      JSON.stringify([
        {
          id: "BIL-J1",
          title: "Visitor · QR-Rechnung",
          actorAndChannel: "Visitor · Own Device",
          invariantsCovered: ["BIL-INV-2"],
          summary: "Test summary",
          steps: [],
          deliverables: [],
        },
      ]),
    );
    writeFileSync(
      join(tmp, "release-walkthroughs.json"),
      JSON.stringify({
        sinceRef: "deploy/prod/firebase/2026-12-01",
        entries: [
          {
            number: 940,
            title: "Improve receipt download banner",
            url: "https://github.com/werkstattwaedi/machine-auth/pull/940",
            walkthrough: {
              kind: "section",
              who: "Visitor on desktop",
              text: "1. Checkout with QR-Rechnung.",
              domainJourneys: ["BIL-J1"],
            },
            uiFiles: ["web/apps/checkout/src/routes/checkout.tsx"],
            needsReleaseWalk: true,
          },
        ],
      }),
    );

    const first = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
    });
    assert.ok(existsSync(first.releaseHtmlPath));
    assert.ok(existsSync(first.manifestPath));
    assert.equal(first.verifiedHeadPath, null);

    // Stale verdict for an older commit must NOT stamp verified-head.json.
    writeFileSync(
      join(billingDir, "verdict.json"),
      JSON.stringify({
        domainId: "billing",
        commit: "old9999",
        auditedAt: "2026-12-24T12:00:00Z",
        verdict: "OK to deploy",
        journeyResults: [{ id: "BIL-J1", result: "OK", note: "Clean" }],
        findings: [],
        noticedAlongTheWay: [],
        notCovered: [],
      }),
    );
    const stale = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
    });
    assert.equal(stale.verifiedHeadPath, null);
    assert.equal(existsSync(join(tmp, "verified-head.json")), false);

    // Matching commit stamps verified-head.json and embeds release delta + verdict.
    writeFileSync(
      join(billingDir, "verdict.json"),
      JSON.stringify({
        domainId: "billing",
        commit: "abc1234",
        auditedAt: "2026-12-26T12:00:00Z",
        verdict: "OK to deploy",
        journeyResults: [{ id: "BIL-J1", result: "OK", note: "Clean" }],
        findings: [],
        noticedAlongTheWay: ["Sample question"],
        notCovered: [],
      }),
    );

    // The report is "Not complete", so there is no receipt either: no test run,
    // and #940 changed a screen that nobody recorded.
    const incomplete = compileReleaseDossier({ dossierRootDir: tmp, gitSha: "abc1234" });
    assert.equal(incomplete.verifiedHeadPath, null);
    const incompleteHtml = readFileSync(incomplete.releaseHtmlPath, "utf-8");
    assert.ok(incompleteHtml.includes("Not complete"));
    assert.ok(incompleteHtml.includes("Tests not run"));
    assert.ok(incompleteHtml.includes("not recorded"));

    writeFileSync(
      join(tmp, "invariants.json"),
      JSON.stringify([invariantResult({ passed: true })]),
    );
    const leftOut = join(tmp, "left-out.json");
    writeFileSync(leftOut, JSON.stringify([{ number: 940, reason: "Replaced by #950" }]));
    const second = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
    });
    assert.ok(second.verifiedHeadPath && existsSync(second.verifiedHeadPath));
    const receipt = JSON.parse(readFileSync(second.verifiedHeadPath!, "utf-8"));
    assert.equal(receipt.verdict, "OK to deploy");
    assert.equal(receipt.commit, "abc1234");

    const html = readFileSync(second.releaseHtmlPath, "utf-8");
    assert.ok(html.includes("Sample question"));
    assert.ok(html.includes("#940 Improve receipt download banner"));
    assert.ok(html.includes("Replaced by #950"));
    assert.ok(html.includes("OK to deploy"));
    assert.equal(/\bonclick=/i.test(html), false);
    assert.doesNotMatch(html, /<link\b|prefers-color-scheme|light-dark\(/i);
    for (const url of html.match(/https?:\/\/[^\s"'<>]+/gi) ?? []) {
      assert.equal(new URL(url).hostname, "github.com");
    }

    // When Step 0 (`.dossier/changes/`) exists, a half-recorded folder (missing steps.json)
    // OR literal `"commit": "HEAD"` in `verdict.json` withholds `verified-head.json`.
    rmSync(leftOut);
    const changesDir = join(tmp, "changes");
    mkdirSync(join(changesDir, "stills"), { recursive: true });
    const halfRecorded = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
    });
    assert.equal(halfRecorded.verifiedHeadPath, null);
    assert.equal(existsSync(join(tmp, "verified-head.json")), false);

    // Minimal 1x1 PNG bytes
    writeFileSync(
      join(changesDir, "stills/01-banner.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    writeFileSync(
      join(changesDir, "steps.json"),
      JSON.stringify({
        viewport: { width: 390, height: 844, mobile: true },
        filmed: false,
        steps: [
          {
            index: 1,
            caption: "1. Inspect updated receipt download banner",
            prs: [940],
            stills: ["stills/01-banner.png"],
          },
        ],
      }),
    );

    // Without `changes/verdict.json`, `verified-head.json` is withheld/removed.
    const missingStepZeroVerdict = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
    });
    assert.equal(missingStepZeroVerdict.verifiedHeadPath, null);
    assert.equal(existsSync(join(tmp, "verified-head.json")), false);

    // Literal `"commit": "HEAD"` in `changes/verdict.json` must also withhold `verified-head.json`.
    writeFileSync(
      join(changesDir, "verdict.json"),
      JSON.stringify({
        domainId: "changes",
        commit: "HEAD",
        auditedAt: "2026-12-26T12:09:00Z",
        verdict: "OK to deploy",
        journeyResults: [],
        findings: [],
        noticedAlongTheWay: [],
        notCovered: [],
      }),
    );
    const literalHeadVerdict = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
    });
    assert.equal(literalHeadVerdict.verifiedHeadPath, null);

    // Once `changes/verdict.json` is written for the target commit (with a pre-existing remark),
    // `verified-head.json` is stamped with worstVerdict ("OK with remarks") and Step 0 appears FIRST.
    writeFileSync(
      join(changesDir, "verdict.json"),
      JSON.stringify({
        domainId: "changes",
        commit: "abc1234",
        auditedAt: "2026-12-26T12:10:00Z",
        verdict: "OK with remarks",
        journeyResults: [{ id: "STEP-0", result: "REMARK", note: "Pre-existing footer spacing" }],
        findings: [
          {
            severity: "minor",
            step: "stills/01-banner.png",
            isNew: false,
            summary: "Pre-existing footer spacing already live before #940",
          },
        ],
        noticedAlongTheWay: [],
        notCovered: [],
      }),
    );

    const withStepZero = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
    });
    assert.ok(withStepZero.verifiedHeadPath && existsSync(withStepZero.verifiedHeadPath));
    const stepZeroReceipt = JSON.parse(readFileSync(withStepZero.verifiedHeadPath!, "utf-8"));
    assert.equal(stepZeroReceipt.verdict, "OK with remarks");
    assert.equal(stepZeroReceipt.stepZeroVerdict, "OK with remarks");

    const full = readFileSync(withStepZero.releaseHtmlPath, "utf-8");
    const order = [
      "OK with remarks",
      "Needs your attention",
      "What changed",
      "<h3>1. Inspect updated receipt download banner",
      "Routine journeys",
      'id="BIL-J1"',
      "Not covered",
    ];
    const at = order.map((t) => full.indexOf(t));
    assert.ok(at.every((n) => n > 0), `missing one of ${order.join()}: ${at.join()}`);
    assert.deepEqual([...at].sort((x, y) => x - y), at);
    assert.ok(full.includes("Tests passed"));
    assert.equal(full.includes("Not complete"), false);
    assert.ok(full.includes("#940</a>"));
    // The finding stands beside its screenshot.
    const attention = full.slice(at[1], at[2]);
    assert.match(attention, /Pre-existing footer spacing/);
    assert.match(attention, /data:image\/png;base64/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function invariantResult(over: { passed: boolean; commit?: string }) {
  return {
    domainId: "billing",
    commit: "abc1234",
    durationMs: 4200,
    finishedAt: "2026-12-26T12:00:00Z",
    ...over,
  };
}

/** A dossier of one domain with two journeys and nothing changed on the screens. */
function writeDossier(tmp: string, verdict: Record<string, unknown> | null): void {
  const dir = join(tmp, "billing");
  mkdirSync(dir, { recursive: true });
  const journey = (id: string, title: string) => ({
    id,
    title,
    actorAndChannel: "Visitor",
    invariantsCovered: [],
    summary: "Summary",
    steps: [],
    deliverables: [],
  });
  writeFileSync(
    join(dir, "journeys.json"),
    JSON.stringify([journey("BIL-J1", "Invoice"), journey("BIL-J3", "<script>x</script>")]),
  );
  writeFileSync(
    join(tmp, "release-walkthroughs.json"),
    JSON.stringify({ sinceRef: "deploy/staging/firebase/2026-12-01", entries: [] }),
  );
  if (verdict) {
    writeFileSync(
      join(dir, "verdict.json"),
      JSON.stringify({
        domainId: "billing",
        commit: "abc1234",
        auditedAt: "2026-12-26T12:00:00Z",
        verdict: "OK to deploy",
        journeyResults: [],
        findings: [],
        noticedAlongTheWay: [],
        notCovered: [],
        ...verdict,
      }),
    );
  }
}

function compile(tmp: string) {
  const res = compileReleaseDossier({ dossierRootDir: tmp, gitSha: "abc1234" });
  return { ...res, html: readFileSync(res.releaseHtmlPath, "utf-8") };
}

function withTmp(run: (tmp: string) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "dossier-report-test-"));
  try {
    run(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("release report folds journeys that are fine and opens the one with a remark", () =>
  withTmp((tmp) => {
    writeDossier(tmp, {
      verdict: "OK with remarks",
      journeyResults: [
        { id: "BIL-J1", result: "OK", note: "Clean" },
        { id: "BIL-J3", result: "REMARK", note: "Small label" },
      ],
      findings: [
        { severity: "minor", journeyId: "BIL-J3", step: "gone.png", summary: "No picture <i>" },
      ],
    });
    writeFileSync(join(tmp, "invariants.json"), JSON.stringify([invariantResult({ passed: true })]));
    const { html } = compile(tmp);
    assert.match(html, /<details class="journey" id="BIL-J1">/);
    assert.match(html, /<details class="journey" id="BIL-J3" open>/);
    assert.match(html, /Nothing changed on the screens/);
    assert.match(html, /→ staging/);
    // A finding whose screenshot is unknown is still shown; recorded text is escaped.
    assert.match(html, /No picture &lt;i&gt;/);
    assert.equal(html.includes("<script>x"), false);
  }));

test("release report: failed tests mean NOT OK and withhold the receipt", () =>
  withTmp((tmp) => {
    writeDossier(tmp, {});
    writeFileSync(join(tmp, "invariants.json"), JSON.stringify([invariantResult({ passed: false })]));
    const { html, verifiedHeadPath } = compile(tmp);
    assert.match(html, /<h1>[^<]*<\/h1>\s*<p class="verdict bad">NOT OK</);
    assert.match(html, /Tests failed/);
    assert.equal(verifiedHeadPath, null);
  }));

test("release report: results for another commit don't count", () =>
  withTmp((tmp) => {
    writeDossier(tmp, {
      commit: "old9999",
      journeyResults: [{ id: "BIL-J1", result: "OK", note: "Clean" }],
    });
    writeFileSync(
      join(tmp, "invariants.json"),
      JSON.stringify([invariantResult({ passed: true, commit: "old9999" })]),
    );
    const { html } = compile(tmp);
    assert.match(html, /<p class="verdict open">Not complete</);
    assert.match(html, /old9999/);
    assert.equal(html.includes("Tests passed"), false);
    assert.match(html, /Not reviewed/);
    assert.match(html, /Unknown until it is reviewed/);
  }));

test("release report names a registered domain that was not recorded", () =>
  withTmp((tmp) => {
    const { html } = compile(tmp);
    assert.match(html, /Billing &amp; Checkout Settlement[^<]*not recorded/);
    assert.match(html, /Not complete/);
  }));

test("invariant results are merged per domain and unreadable files count as not run", () =>
  withTmp((tmp) => {
    const path = join(tmp, "invariants.json");
    assert.deepEqual(readInvariantResults(tmp), []);
    recordInvariantResult(tmp, { ...invariantResult({ passed: false }) });
    recordInvariantResult(tmp, { ...invariantResult({ passed: true }) });
    assert.deepEqual(readInvariantResults(tmp).map((r) => r.passed), [true]);
    writeFileSync(path, "{broken");
    assert.deepEqual(readInvariantResults(tmp), []);
  }));

const passedTests = (tmp: string) =>
  writeFileSync(join(tmp, "invariants.json"), JSON.stringify([invariantResult({ passed: true })]));
const bothOk = [
  { id: "BIL-J1", result: "OK", note: "" },
  { id: "BIL-J3", result: "OK", note: "" },
];

test("release report: the headline is never better than the results below it", () =>
  withTmp((tmp) => {
    passedTests(tmp);
    writeDossier(tmp, { journeyResults: bothOk });
    assert.match(compile(tmp).html, /<p class="verdict ok">OK to deploy</);

    writeDossier(tmp, { journeyResults: bothOk.slice(0, 1) });
    const unreviewed = compile(tmp);
    assert.match(unreviewed.html, /<p class="verdict open">Not complete</);
    assert.match(unreviewed.html, /<li>[^<]*BIL-J3[^<]*Not reviewed/);
    assert.equal(unreviewed.verifiedHeadPath, null);

    writeDossier(tmp, { journeyResults: [bothOk[0], { ...bothOk[1], result: "FAIL" }] });
    assert.match(compile(tmp).html, /<p class="verdict bad">NOT OK</);

    writeDossier(tmp, {
      journeyResults: bothOk,
      findings: [{ severity: "blocker", isNew: true, summary: "Broken" }],
    });
    assert.match(compile(tmp).html, /<p class="verdict bad">NOT OK</);
  }));

test("release report: a change missing from the recording is a gap, one left out on purpose is not", () =>
  withTmp((tmp) => {
    passedTests(tmp);
    writeDossier(tmp, { journeyResults: bothOk });
    const entry = (number: number) => ({
      number,
      title: `Change ${number}`,
      url: `https://github.com/werkstattwaedi/machine-auth/pull/${number}`,
      uiFiles: [],
      needsReleaseWalk: true,
    });
    const listed = { sinceRef: "deploy/prod/firebase/2026-12-01", entries: [entry(1), entry(2)] };
    writeFileSync(join(tmp, "release-walkthroughs.json"), JSON.stringify(listed));
    mkdirSync(join(tmp, "changes"), { recursive: true });
    writeFileSync(
      join(tmp, "changes/steps.json"),
      JSON.stringify({ steps: [{ index: 1, caption: "One", prs: [1], stills: [] }] }),
    );
    writeFileSync(
      join(tmp, "changes/verdict.json"),
      JSON.stringify({ commit: "abc1234", verdict: "OK to deploy", journeyResults: [], findings: [] }),
    );
    const missing = compile(tmp).html;
    assert.match(missing, /Not complete/);
    assert.match(missing, /<li>[^<]*not recorded[^<]*#2/);

    writeFileSync(
      join(tmp, "left-out.json"),
      JSON.stringify([{ number: 2, reason: "Nobody would <notice>" }]),
    );
    const explained = compile(tmp).html;
    assert.match(explained, /<p class="verdict ok">OK to deploy</);
    assert.match(explained, /Nobody would &lt;notice&gt;/);

    // A list of changes made for another commit may miss some.
    writeFileSync(
      join(tmp, "release-walkthroughs.json"),
      JSON.stringify({ ...listed, commit: "old9999" }),
    );
    assert.match(compile(tmp).html, /Not complete/);
  }));

test("release report: re-recorded screens, lost pictures and an unknown list of changes are gaps", () =>
  withTmp((tmp) => {
    passedTests(tmp);
    writeDossier(tmp, { journeyResults: bothOk });
    assert.ok(compile(tmp).verifiedHeadPath);

    const verdictPath = join(tmp, "billing/verdict.json");
    const longAgo = new Date("2026-01-01");
    utimesSync(verdictPath, longAgo, longAgo);
    const outdated = compile(tmp);
    assert.match(outdated.html, /recorded again/);
    assert.equal(outdated.verifiedHeadPath, null);

    writeDossier(tmp, { journeyResults: bothOk });
    mkdirSync(join(tmp, "changes"), { recursive: true });
    writeFileSync(
      join(tmp, "changes/steps.json"),
      JSON.stringify({ steps: [{ index: 1, caption: "One", stills: ["stills/lost.png"] }] }),
    );
    writeFileSync(
      join(tmp, "changes/verdict.json"),
      JSON.stringify({ commit: "abc1234", verdict: "OK to deploy", findings: [] }),
    );
    const lost = compile(tmp);
    assert.match(lost.html, /<li>[^<]*stills\/lost\.png/);
    assert.equal(lost.verifiedHeadPath, null);

    mkdirSync(join(tmp, "changes/stills"));
    writeFileSync(join(tmp, "changes/stills/lost.png"), "x");
    assert.ok(compile(tmp).verifiedHeadPath);
    rmSync(join(tmp, "release-walkthroughs.json"));
    assert.equal(compile(tmp).verifiedHeadPath, null);
  }));

test("a mistake in left-out.json is named", () =>
  withTmp((tmp) => {
    writeFileSync(join(tmp, "left-out.json"), JSON.stringify([{ number: 931 }]));
    assert.throws(() => compile(tmp), /left-out\.json must be a list/);
  }));

test("a run that never tested anything is not a result", () => {
  assert.equal(outcomeOf(0), "passed");
  assert.equal(outcomeOf(1), "failed");
  assert.equal(outcomeOf(75), "not-run"); // all port blocks held
  assert.equal(outcomeOf(null), "not-run"); // killed
  assert.equal(outcomeOf(130), "not-run"); // Ctrl+C
});
