// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { compileReleaseDossier } from "./compile-release-dossier.ts";
import { DOSSIER_DOMAINS, DOSSIER_LEGS } from "./dossier/registry.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("every registered dossier domain points to an existing charter and unique leg ids/ports", () => {
  assert.ok(DOSSIER_DOMAINS.length >= 1);
  const legIds = new Set<string>();
  const ports = new Set<number>();

  for (const domain of DOSSIER_DOMAINS) {
    assert.ok(
      existsSync(resolve(ROOT, domain.charterPath)),
      `Missing charter ${domain.charterPath}`,
    );
    for (const leg of domain.legs) {
      assert.equal(leg.domainId, domain.domainId);
      assert.ok(!legIds.has(leg.legId), `Duplicate legId ${leg.legId}`);
      legIds.add(leg.legId);
      assert.ok(!ports.has(leg.vitePort), `Duplicate vitePort ${leg.vitePort}`);
      ports.add(leg.vitePort);
      assert.ok(
        existsSync(resolve(ROOT, "web/apps", leg.app, leg.playwrightConfig)),
        `Missing Playwright config for ${leg.legId}`,
      );
    }
  }
});

test("run-dossier-leg.ts --list-json emits the CI matrix without extra output", () => {
  const out = execFileSync(
    "npx",
    ["tsx", "scripts/run-dossier-leg.ts", "--list-json"],
    { cwd: ROOT, encoding: "utf-8" },
  );
  const parsed = JSON.parse(out) as Array<{ legId: string; domainId: string; app: string }>;
  assert.equal(parsed.length, DOSSIER_LEGS.length);
  assert.deepEqual(
    parsed.map((p) => p.legId),
    DOSSIER_LEGS.map((l) => l.legId),
  );
});

test("compileReleaseDossier writes manifest.json and stamps verified-head.json once audited", () => {
  const tmp = mkdtempSync(join(tmpdir(), "dossier-compile-test-"));
  try {
    const billingDir = join(tmp, "billing");
    mkdirSync(join(billingDir, "assets"), { recursive: true });
    writeFileSync(
      join(billingDir, "checkout-journeys.json"),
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

    const first = compileReleaseDossier({
      dossierRootDir: tmp,
      gitSha: "abc1234",
      propertyRuns: 20,
    });
    assert.ok(existsSync(first.releaseHtmlPath));
    assert.ok(existsSync(first.manifestPath));
    assert.equal(first.verifiedHeadPath, null);

    writeFileSync(
      join(billingDir, "verdict.json"),
      JSON.stringify({
        domainId: "billing",
        commit: "abc1234",
        auditedAt: "2026-12-24T12:00:00Z",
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
    const html = readFileSync(second.releaseHtmlPath, "utf-8");
    assert.ok(html.includes("Pre-Deploy Multimodal Audit Verdict: OK to deploy"));
    assert.ok(html.includes("Sample question"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
