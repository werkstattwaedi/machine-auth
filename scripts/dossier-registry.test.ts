// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { compileReleaseDossier } from "./compile-release-dossier.ts";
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
      propertyRuns: 20,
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
      propertyRuns: 20,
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

    const second = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
      propertyRuns: 20,
    });
    assert.ok(second.verifiedHeadPath && existsSync(second.verifiedHeadPath));
    const receipt = JSON.parse(readFileSync(second.verifiedHeadPath!, "utf-8"));
    assert.equal(receipt.verdict, "OK to deploy");
    assert.equal(receipt.commit, "abc1234");

    const html = readFileSync(second.releaseHtmlPath, "utf-8");
    assert.ok(html.includes("Pre-Deploy Multimodal Audit Verdict: OK to deploy"));
    assert.ok(html.includes("Sample question"));
    assert.ok(html.includes("Changes on the Screens in This Release"));
    assert.ok(html.includes("#940 Improve receipt download banner"));

    // When Step 0 (`.dossier/changes/`) exists, a half-recorded folder (missing steps.json)
    // OR literal `"commit": "HEAD"` in `verdict.json` withholds `verified-head.json`.
    const changesDir = join(tmp, "changes");
    mkdirSync(join(changesDir, "stills"), { recursive: true });
    const halfRecorded = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
      propertyRuns: 20,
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
      propertyRuns: 20,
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
      propertyRuns: 20,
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
      propertyRuns: 20,
    });
    assert.ok(withStepZero.verifiedHeadPath && existsSync(withStepZero.verifiedHeadPath));
    const stepZeroReceipt = JSON.parse(readFileSync(withStepZero.verifiedHeadPath!, "utf-8"));
    assert.equal(stepZeroReceipt.verdict, "OK with remarks");
    assert.equal(stepZeroReceipt.stepZeroVerdict, "OK with remarks");

    const htmlWithStepZero = readFileSync(withStepZero.releaseHtmlPath, "utf-8");
    const stepZeroIdx = htmlWithStepZero.indexOf(
      "Step 0 — What Changed on the Screens in This Release",
    );
    const domainJourneyIdx = htmlWithStepZero.indexOf("BIL-J1 — Visitor · QR-Rechnung");
    assert.ok(stepZeroIdx > 0, "Expected Step 0 section in release-dossier.html");
    assert.ok(
      stepZeroIdx < domainJourneyIdx,
      "Expected Step 0 section to appear BEFORE domain journeys in release-dossier.html",
    );
    assert.ok(htmlWithStepZero.includes("1. Inspect updated receipt download banner"));
    assert.ok(htmlWithStepZero.includes("#940</a>"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
