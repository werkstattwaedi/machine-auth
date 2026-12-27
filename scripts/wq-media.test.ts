// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertEmulatorOnlyDir,
  listCaptures,
  listVerifyMedia,
  renderMarkdown,
  renderVerifyMarkdown,
  resolveGithubToken,
} from "./wq-media.ts";
import type { RecordedRunManifest } from "./verify/types.ts";

test("legacy <phase>/<project>/<name>.png layout lists captures and renders before/after tables", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wq-media-legacy-"));
  try {
    mkdirSync(join(tmp, "before/desktop"), { recursive: true });
    mkdirSync(join(tmp, "after/desktop"), { recursive: true });
    mkdirSync(join(tmp, "after/mobile"), { recursive: true });
    writeFileSync(join(tmp, "before/desktop/01-home.png"), "png");
    writeFileSync(join(tmp, "after/desktop/01-home.png"), "png");
    writeFileSync(join(tmp, "after/desktop/02-new.png"), "png");
    writeFileSync(join(tmp, "after/mobile/01-home.png"), "png");

    assert.equal(listVerifyMedia(tmp), null);
    const captures = listCaptures(tmp);
    assert.equal(captures.length, 4);

    const md = renderMarkdown(
      captures,
      (rel) => `https://raw.githubusercontent.com/werkstattwaedi/machine-auth/sha123/issue-42/${rel}`,
      "Nach Review",
    );
    assert.match(md, /<!-- claude-workqueue-media -->/);
    assert.match(md, /### Nach Review/);
    assert.match(md, /\*\*Desktop\*\*/);
    assert.match(md, /\*\*Mobil\*\*/);
    assert.match(md, /width="480"/);
    assert.match(md, /width="260"/);
    assert.match(md, /`02-new` \| — \| <img /);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test(".verify/<name> walkthrough layout collects steps.json, stills, PDF/mail PNGs, and .webm clips", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wq-media-verify-"));
  try {
    mkdirSync(join(tmp, "before/stills"), { recursive: true });
    mkdirSync(join(tmp, "before/clips"), { recursive: true });
    mkdirSync(join(tmp, "after/stills"), { recursive: true });
    mkdirSync(join(tmp, "after/clips"), { recursive: true });
    mkdirSync(join(tmp, "after/assets"), { recursive: true });

    writeFileSync(join(tmp, "before/video.webm"), "webm-before");
    writeFileSync(join(tmp, "before/clips/01-pay.webm"), "clip-before");
    writeFileSync(join(tmp, "before/stills/01-pay.png"), "png-before");

    writeFileSync(join(tmp, "after/video.webm"), "webm-after");
    writeFileSync(join(tmp, "after/clips/01-pay.webm"), "clip-after");
    writeFileSync(join(tmp, "after/stills/01-pay.png"), "png-after");
    writeFileSync(join(tmp, "after/assets/pdf-bill1-p1.png"), "pdf-png");
    writeFileSync(join(tmp, "after/assets/mail-bill1.png"), "mail-png");

    const beforeManifest: RecordedRunManifest = {
      viewport: { width: 390, height: 844, mobile: true },
      filmed: true,
      steps: [
        {
          index: 1,
          caption: "They pay online (A\\|B).",
          clip: "clips/01-pay.webm",
          stills: ["stills/01-pay.png"],
        },
      ],
    };
    const afterManifest: RecordedRunManifest = {
      viewport: { width: 390, height: 844, mobile: true },
      filmed: true,
      steps: [
        {
          index: 1,
          caption: "They pay online (A\\|B).",
          clip: "clips/01-pay.webm",
          stills: ["stills/01-pay.png"],
          deliverables: [
            {
              label: "Quittung",
              billId: "bill1",
              reference: "RE-430010",
              document: "quittung",
              documentLabel: "Quittung",
              paymentMethod: "wallee_web",
              paidVia: "wallee_web",
              amountChf: "CHF 21.00",
              paid: true,
              pdfPageFiles: ["assets/pdf-bill1-p1.png"],
              mail: {
                to: "e2e-test@werkstattwaedi.ch",
                templateAlias: "test-bill-receipt-visit",
                subjectSummary: "Quittung RE-430010",
                attachments: ["Quittung-RE-430010.pdf"],
                variables: { INVOICE_NUMBER: "RE-430010" },
                imageFile: "assets/mail-bill1.png",
              },
            },
          ],
        },
      ],
    };

    writeFileSync(join(tmp, "before/steps.json"), JSON.stringify(beforeManifest, null, 2));
    writeFileSync(join(tmp, "after/steps.json"), JSON.stringify(afterManifest, null, 2));

    // Legacy `listCaptures` ignores verify layouts so `stills`/`clips` never become projects.
    assert.deepEqual(listCaptures(tmp), []);

    const bundle = listVerifyMedia(tmp);
    assert.ok(bundle);
    assert.equal(bundle.files.length, 8);
    assert.ok(bundle.files.some((f) => f.rel === "after/video.webm"));
    assert.ok(bundle.files.some((f) => f.rel === "after/clips/01-pay.webm"));
    assert.ok(bundle.files.some((f) => f.rel === "after/assets/pdf-bill1-p1.png"));
    assert.ok(bundle.files.some((f) => f.rel === "after/assets/mail-bill1.png"));

    const md = renderVerifyMarkdown(
      bundle,
      (rel) => `https://raw.githubusercontent.com/werkstattwaedi/machine-auth/deadbeef/verify-pay/${rel}`,
      "Walkthrough",
    );
    assert.match(md, /### Walkthrough/);
    assert.match(md, /Vorher \(Video\) \| Nachher \(Video\)/);
    assert.match(md, /after\/video\.webm/);
    assert.match(md, /after\/clips\/01-pay\.webm/);
    assert.match(md, /after\/stills\/01-pay\.png/);
    assert.ok(md.includes("They pay online (A\\\\\\|B)."));
    assert.match(md, /after\/assets\/pdf-bill1-p1\.png/);
    assert.match(md, /after\/assets\/mail-bill1\.png/);
    // Mobile viewport (width 390) renders 260px thumbnails.
    assert.match(md, /width="260"/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveGithubToken falls back from workqueue-gh-token.sh to GH_TOKEN and gh auth token", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wq-token-"));
  const fakeScript = join(tmp, "workqueue-gh-token.sh");
  writeFileSync(fakeScript, "#!/bin/sh\n");
  try {
    // 1. Script succeeds -> wins over env.
    assert.equal(
      resolveGithubToken({
        scriptPath: fakeScript,
        env: { GH_TOKEN: "env-tok" },
        exec: (cmd) => (cmd === fakeScript ? "wq-script-tok\n" : "gh-cli-tok"),
      }),
      "wq-script-tok",
    );

    // 2. Script fails -> falls back to GH_TOKEN / GITHUB_TOKEN.
    assert.equal(
      resolveGithubToken({
        scriptPath: fakeScript,
        env: { GITHUB_TOKEN: "env-fallback-tok" },
        exec: (cmd) => {
          if (cmd === fakeScript) throw new Error("missing app key");
          return "gh-cli-tok";
        },
      }),
      "env-fallback-tok",
    );

    // 3. No script and no env -> falls back to `gh auth token`.
    assert.equal(
      resolveGithubToken({
        scriptPath: join(tmp, "nonexistent.sh"),
        env: {},
        exec: (cmd, args) => {
          assert.equal(cmd, "gh");
          assert.deepEqual(args, ["auth", "token"]);
          return "gh-cli-tok\n";
        },
      }),
      "gh-cli-tok",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("assertEmulatorOnlyDir blocks staging smoke, operations, and missing-portBlock directories", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wq-guard-"));
  try {
    // 1. Forbidden path segments (/machine-auth-operations/, /smoke/, /.agent/), including via symlink
    for (const seg of ["machine-auth-operations/run1", "smoke/2026-12-26", ".agent/session"]) {
      const forbiddenDir = join(tmp, seg);
      mkdirSync(forbiddenDir, { recursive: true });
      assert.throws(() => assertEmulatorOnlyDir(forbiddenDir), /forbidden/);
    }
    const symlinkTarget = join(tmp, "smoke/linked-run");
    mkdirSync(symlinkTarget, { recursive: true });
    const benignLink = join(tmp, "verify-safe-name");
    symlinkSync(symlinkTarget, benignLink);
    assert.throws(() => assertEmulatorOnlyDir(benignLink), /forbidden/);

    // 2. Staging smoke driver.json (`runId`) in root or `after/`
    const smokeDriverDir = join(tmp, "verify-with-runid");
    mkdirSync(join(smokeDriverDir, "after"), { recursive: true });
    writeFileSync(
      join(smokeDriverDir, "after/driver.json"),
      JSON.stringify({ port: 41234, pid: 1234, runId: "2026-12-26T10-00-00Z" }),
    );
    assert.throws(() => assertEmulatorOnlyDir(smokeDriverDir), /runId/);

    // 3. driver.json lacking `portBlock`
    const noPortBlockDir = join(tmp, "verify-no-portblock");
    mkdirSync(noPortBlockDir, { recursive: true });
    writeFileSync(join(noPortBlockDir, "driver.json"), JSON.stringify({ port: 41234, pid: 1234 }));
    assert.throws(() => assertEmulatorOnlyDir(noPortBlockDir), /portBlock/);

    // 4. Valid emulator verify directory with `portBlock` passes cleanly
    const validEmulatorDir = join(tmp, "verify-valid");
    mkdirSync(join(validEmulatorDir, "after"), { recursive: true });
    writeFileSync(
      join(validEmulatorDir, "after/driver.json"),
      JSON.stringify({ port: 41234, pid: 1234, portBlock: "ci-1" }),
    );
    assert.doesNotThrow(() => assertEmulatorOnlyDir(validEmulatorDir));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
