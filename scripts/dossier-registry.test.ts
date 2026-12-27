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
            needsExtraReleaseWalk: false,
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
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
