// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertEmulatorOnlyDir,
  assertEmulatorOnlyFile,
  extractUploadedSlotUrls,
  isGhAttachSupportedVersion,
  listCaptures,
  listVerifyMedia,
  parsePublishCliArgs,
  renderMarkdown,
  renderVerifyMarkdown,
  resolveGithubToken,
  selectFilesForGhAttach,
  spliceMediaIntoBody,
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

test(".verify/<name> walkthrough layout collects steps.json, stills, PDF/mail PNGs, inline .webp animations, and .webm clips without <video> tags", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wq-media-verify-"));
  try {
    mkdirSync(join(tmp, "before/stills"), { recursive: true });
    mkdirSync(join(tmp, "before/clips"), { recursive: true });
    mkdirSync(join(tmp, "after/stills"), { recursive: true });
    mkdirSync(join(tmp, "after/clips"), { recursive: true });
    mkdirSync(join(tmp, "after/assets"), { recursive: true });

    writeFileSync(join(tmp, "before/video.webp"), "webp-before");
    writeFileSync(join(tmp, "before/video.webm"), "webm-before");
    writeFileSync(join(tmp, "before/clips/01-pay.webp"), "webp-clip-before");
    writeFileSync(join(tmp, "before/clips/01-pay.webm"), "clip-before");
    writeFileSync(join(tmp, "before/stills/01-pay.png"), "png-before");

    writeFileSync(join(tmp, "after/video.webp"), "webp-after");
    writeFileSync(join(tmp, "after/video.webm"), "webm-after");
    writeFileSync(join(tmp, "after/clips/01-pay.webp"), "webp-clip-after");
    writeFileSync(join(tmp, "after/clips/01-pay.webm"), "clip-after");
    writeFileSync(join(tmp, "after/stills/01-pay.png"), "png-after");
    writeFileSync(join(tmp, "after/assets/pdf-bill1-p1.png"), "pdf-png");
    writeFileSync(join(tmp, "after/assets/mail-bill1.png"), "mail-png");

    const beforeManifest: RecordedRunManifest = {
      viewport: { width: 390, height: 844, mobile: true },
      filmed: true,
      webpVideo: "video.webp",
      steps: [
        {
          index: 1,
          caption: "They pay online (A\\|B).",
          clip: "clips/01-pay.webm",
          webpClip: "clips/01-pay.webp",
          stills: ["stills/01-pay.png"],
        },
      ],
    };
    const afterManifest: RecordedRunManifest = {
      viewport: { width: 390, height: 844, mobile: true },
      filmed: true,
      webpVideo: "video.webp",
      steps: [
        {
          index: 1,
          caption: "They pay online (A\\|B).",
          clip: "clips/01-pay.webm",
          webpClip: "clips/01-pay.webp",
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
    assert.equal(bundle.files.length, 12);
    assert.ok(bundle.files.some((f) => f.rel === "after/video.webp"));
    assert.ok(bundle.files.some((f) => f.rel === "after/video.webm"));
    assert.ok(bundle.files.some((f) => f.rel === "after/clips/01-pay.webp"));
    assert.ok(bundle.files.some((f) => f.rel === "after/clips/01-pay.webm"));
    assert.ok(bundle.files.some((f) => f.rel === "after/assets/pdf-bill1-p1.png"));
    assert.ok(bundle.files.some((f) => f.rel === "after/assets/mail-bill1.png"));

    const md = renderVerifyMarkdown(
      bundle,
      (rel) => `https://raw.githubusercontent.com/werkstattwaedi/machine-auth/deadbeef/verify-pay/${rel}`,
      "Walkthrough",
    );
    assert.match(md, /### Walkthrough/);
    assert.match(md, /Vorher \(Ablauf\) \| Nachher \(Ablauf\)/);
    assert.match(md, /<img src="https:\/\/raw\.githubusercontent\.com\/[^"]+\/after\/video\.webp"/);
    assert.match(md, /after\/video\.webm/);
    assert.match(md, /after\/clips\/01-pay\.webp/);
    assert.match(md, /after\/clips\/01-pay\.webm/);
    assert.match(md, /after\/stills\/01-pay\.png/);
    assert.ok(md.includes("They pay online (A\\\\\\|B)."));
    assert.match(md, /after\/assets\/pdf-bill1-p1\.png/);
    assert.match(md, /after\/assets\/mail-bill1\.png/);
    // Never emit <video> tags pointing to raw.githubusercontent.com (GitHub GFM strips them).
    assert.doesNotMatch(md, /<video\b/i);
    // Mobile viewport (width 390) renders 260px thumbnails.
    assert.match(md, /width="260"/);

    // When `urlFor` returns GitHub `user-attachments` URLs (`gh --attach`),
    // full `.webm` videos render as bare-line native GitHub `<video>` embeds
    // and redundant `.webp` duplicates are pruned from the attachment list.
    const ghFiles = selectFilesForGhAttach(bundle);
    assert.equal(
      ghFiles.some((f) => f.rel.endsWith(".webp")),
      false,
      "redundant .webp files should be skipped when .webm and static .png exist",
    );
    const ghMd = renderVerifyMarkdown(
      { ...bundle, files: ghFiles },
      (rel) =>
        `https://github.com/user-attachments/assets/${
          rel.startsWith("before/") ? "11111111-2222-3333-4444-555555555555" : "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        }`,
      "Walkthrough",
    );
    assert.match(
      ghMd,
      /\*\*Vorher \(Video\)\*\*\n\nhttps:\/\/github\.com\/user-attachments\/assets\/11111111-2222-3333-4444-555555555555\n\n\*\*Nachher \(Video\)\*\*\n\nhttps:\/\/github\.com\/user-attachments\/assets\/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/,
    );
    assert.doesNotMatch(ghMd, /<video\b/i);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("spliceMediaIntoBody, parsePublishCliArgs, and isGhAttachSupportedVersion handle gh --attach workflows", () => {
  assert.equal(isGhAttachSupportedVersion("gh version 2.86.0 (2026-01-10)\n"), false);
  assert.equal(isGhAttachSupportedVersion("gh version 2.99.0 (2026-09-01)\n"), true);
  assert.equal(isGhAttachSupportedVersion("gh version 2.108.0 (2026-12-16)\n"), true);

  assert.deepEqual(parsePublishCliArgs(["--pr", "930", ".verify/pay", "--title", "Vorher / Nachher"]), {
    title: "Vorher / Nachher",
    target: { kind: "pr-body", number: 930 },
    slug: "pr-930",
    dir: ".verify/pay",
  });
  assert.deepEqual(parsePublishCliArgs(["--comment-issue", "#42", ".verify/pay"]), {
    title: undefined,
    target: { kind: "issue-comment", number: 42 },
    slug: "pr-42",
    dir: ".verify/pay",
  });

  const prBody = [
    "## Summary",
    "Fix online return.",
    "",
    "## Walkthrough",
    "**Who:** Member on mobile.",
    "1. Pay online.",
    "**Domain journeys:** BIL-J4",
    "",
    "Deploy: functions, hosting:checkout",
  ].join("\n");

  const media1 = "<!-- claude-workqueue-media -->\n### Take 1\n<!-- /claude-workqueue-media -->";
  const spliced1 = spliceMediaIntoBody(prBody, media1);
  assert.match(
    spliced1,
    /\*\*Domain journeys:\*\* BIL-J4\n\n<!-- claude-workqueue-media -->\n### Take 1\n<!-- \/claude-workqueue-media -->\n\nDeploy: functions, hosting:checkout/,
  );

  // Re-running replaces the previous media block in place without duplicating.
  const media2 = "<!-- claude-workqueue-media -->\n### Take 2\n<!-- /claude-workqueue-media -->";
  const spliced2 = spliceMediaIntoBody(spliced1, media2);
  assert.equal(spliced2.includes("Take 1"), false);
  assert.equal(spliced2.includes("Take 2"), true);
  assert.equal((spliced2.match(/claude-workqueue-media/g) ?? []).length, 2);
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
    mkdirSync(join(validEmulatorDir, "after/stills"), { recursive: true });
    writeFileSync(
      join(validEmulatorDir, "after/driver.json"),
      JSON.stringify({ port: 41234, pid: 1234, portBlock: "ci-1" }),
    );
    assert.doesNotThrow(() => assertEmulatorOnlyDir(validEmulatorDir));

    // 5. Symlinked file inside a valid emulator directory pointing to `/smoke/` is blocked!
    const secretSmokeShot = join(symlinkTarget, "01-staging.png");
    writeFileSync(secretSmokeShot, "png");
    const sneakySymlinkFile = join(validEmulatorDir, "after/stills/01-sneaky.png");
    symlinkSync(secretSmokeShot, sneakySymlinkFile);
    assert.throws(() => assertEmulatorOnlyFile(sneakySymlinkFile), /forbidden/);
    assert.throws(() => listVerifyMedia(validEmulatorDir), /forbidden/);
    rmSync(sneakySymlinkFile, { force: true });

    // 6. `..` path traversal in `steps.json` is rejected!
    writeFileSync(
      join(validEmulatorDir, "after/steps.json"),
      JSON.stringify({
        viewport: { width: 390, height: 844, mobile: true },
        filmed: false,
        steps: [{ index: 1, caption: "Escape", stills: ["../../outside.png"] }],
      }),
    );
    assert.throws(() => listVerifyMedia(validEmulatorDir), /path traversal/);

    // 7. Linear slot extraction parses user-attachments URLs without ReDoS backtracking.
    const adversarial =
      "OWW_SLOT_0: ".repeat(4000) +
      "\n<!-- oww-attach-staging -->\n" +
      "OWW_SLOT_0: [slot-0.webm](https://github.com/user-attachments/assets/1e0ade5e-50c7-4a57-b818-630a988d835a)\n" +
      "OWW_SLOT_1: ![slot-1](./unrewritten.png)\n" +
      "<!-- /oww-attach-staging -->\n";
    const slots = extractUploadedSlotUrls(adversarial);
    assert.equal(
      slots.get(0),
      "https://github.com/user-attachments/assets/1e0ade5e-50c7-4a57-b818-630a988d835a",
    );
    assert.equal(slots.has(1), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
