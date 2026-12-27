// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { checkWalkthrough, isUiFile, parseWalkthrough } from "./check-walkthrough.ts";

const UI = "web/apps/checkout/src/routes/index.tsx";
const RAW_MEDIA =
  "https://raw.githubusercontent.com/werkstattwaedi/machine-auth/workqueue-media/pr-928/after-01.png";

const GOOD = `## Summary

Clarifies online payment in-flight banner.

Deploy: none — hosting and functions only

## Walkthrough

**Who:** signed-in member on their mobile phone.
**Setup:** an open visit with CHF 12.00 of material.

1. They open the visit and choose online payment.
2. They return to the account overview while capture is still pending.

**Domain journeys:** BIL-J4, BIL-J5

![In-flight banner](${RAW_MEDIA})

## Test plan

- \`npm test\`
`;

const check = (body: string, paths = [UI], author = "someone") =>
  checkWalkthrough({ body, author, paths });

test("isUiFile matches web UI, kiosk renderer, PDFs, and email-contract while excluding tests", () => {
  for (const path of [
    UI,
    "web/apps/admin/src/routes/bills.tsx",
    "web/apps/checkout/src/index.css",
    "web/modules/components/app-header/app-menu.tsx",
    "web/modules/index.css",
    "web/apps/checkout/index.html",
    "web/apps/mcp/public/frame.html",
    "checkout-kiosk/renderer/index.html",
    "checkout-kiosk/renderer/App.tsx",
    "checkout-kiosk/renderer/styles.css",
    "functions/src/invoice/build_invoice_pdf.ts",
    "shared/src/email-contract.ts",
  ]) {
    assert.equal(isUiFile(path), true, `expected UI file: ${path}`);
  }

  for (const path of [
    "web/apps/checkout/src/routes/index.test.tsx",
    "web/modules/components/button.test.tsx",
    "web/modules/test/fixture.tsx",
    "web/apps/checkout/e2e/x.spec.ts",
    "web/modules/lib/auth.ts",
    "checkout-kiosk/renderer/App.test.tsx",
    "checkout-kiosk/src/main.ts",
    "functions/src/invoice/build_invoice_pdf.test.ts",
    "functions/src/invoice/correct_checkouts.ts",
    "shared/src/email-contract.test.ts",
    "shared/src/billing.ts",
    "docs/ux-review.md",
  ]) {
    assert.equal(isUiFile(path), false, `expected non-UI file: ${path}`);
  }

  assert.deepEqual(check("nothing here", ["functions/src/index.ts"]), []);
  assert.deepEqual(check("nothing here", [UI], "dependabot[bot]"), []);
  assert.deepEqual(check("nothing here", [UI], "app/dependabot"), []);
});

test("a complete walkthrough section passes across supported media formats and journey declarations", () => {
  assert.deepEqual(check(GOOD), []);
  assert.deepEqual(check(GOOD.replaceAll("\n", "\r\n")), []);
  assert.deepEqual(
    check(
      GOOD.replace(
        `![In-flight banner](${RAW_MEDIA})`,
        "https://github.com/user-attachments/assets/1234-5678",
      ),
    ),
    [],
  );
  assert.deepEqual(
    check(
      GOOD.replace(
        `![In-flight banner](${RAW_MEDIA})`,
        "https://github.com/user-attachments/files/999/walkthrough.webm",
      ),
    ),
    [],
  );
  assert.deepEqual(
    check(
      GOOD.replace(
        `![In-flight banner](${RAW_MEDIA})`,
        `<video src="${RAW_MEDIA}" controls></video>`,
      ),
    ),
    [],
  );
  assert.deepEqual(
    check(
      GOOD.replace(
        `![In-flight banner](${RAW_MEDIA})`,
        `<img src="https://example.org/shot.png" width="360" />`,
      ),
    ),
    [],
  );
  assert.deepEqual(
    check(GOOD.replace("**Domain journeys:** BIL-J4, BIL-J5", "**Domain journeys:** none")),
    [],
  );

  const parsed = parseWalkthrough(GOOD);
  assert.deepEqual(parsed, {
    kind: "section",
    text: parsed && parsed.kind === "section" ? parsed.text : "",
    who: "signed-in member on their mobile phone.",
    setup: "an open visit with CHF 12.00 of material.",
    domainJourneys: ["BIL-J4", "BIL-J5"],
  });

  const parsedNoneJourneys = parseWalkthrough(
    GOOD.replace(
      "**Domain journeys:** BIL-J4, BIL-J5",
      "**Domain journeys:** none — rare error recovery banner",
    ),
  );
  assert.equal(parsedNoneJourneys?.kind, "section");
  if (parsedNoneJourneys?.kind === "section") {
    assert.deepEqual(parsedNoneJourneys.domainJourneys, []);
  }
});

test("missing section or any missing/placeholder required field fails", () => {
  assert.match(check("## Summary\n\nx")[0], /no `## Walkthrough`/);

  // 1. Missing or placeholder Who
  assert.match(
    check(GOOD.replace("**Who:** signed-in member on their mobile phone.", ""))[0],
    /who/i,
  );
  assert.match(
    check(
      GOOD.replace(
        "**Who:** signed-in member on their mobile phone.",
        "**Who:** <the person and their device>",
      ),
    )[0],
    /who/i,
  );

  // 2. Missing or placeholder numbered steps
  assert.match(check(GOOD.replace(/^\d+\..*$/gm, ""))[0], /numbered steps/);
  assert.match(
    check(GOOD.replace(/^\d+\..*$/gm, "1. <what they do, step by step>"))[0],
    /numbered steps/,
  );

  // 3. Missing, placeholder, or malformed Domain journeys
  assert.match(
    check(GOOD.replace("**Domain journeys:** BIL-J4, BIL-J5", ""))[0],
    /Domain journeys/,
  );
  assert.match(
    check(
      GOOD.replace(
        "**Domain journeys:** BIL-J4, BIL-J5",
        "**Domain journeys:** <e.g. BIL-J4, or none>",
      ),
    )[0],
    /placeholder/,
  );
  assert.match(
    check(GOOD.replace("**Domain journeys:** BIL-J4, BIL-J5", "**Domain journeys:** billing"))[0],
    /must list domain journey IDs/,
  );

  // 4. Missing media and missing/placeholder Not recorded
  assert.match(
    check(GOOD.replace(`![In-flight banner](${RAW_MEDIA})`, "will record later"))[0],
    /no recording/,
  );
  const unrecorded = (why: string) =>
    check(GOOD.replace(`![In-flight banner](${RAW_MEDIA})`, `**Not recorded:** ${why}`));
  assert.deepEqual(unrecorded("offline environment without workqueue-media credentials"), []);
  assert.match(unrecorded("<why>")[0], /no recording/);
  assert.match(unrecorded("")[0], /no recording/);

  // Media placed outside `## Walkthrough` (e.g. in Test plan) does not satisfy the section check
  assert.match(
    check(GOOD.replace(`![In-flight banner](${RAW_MEDIA})`, "") + `\n![other](${RAW_MEDIA})\n`)[0],
    /no recording/,
  );
});

test("Walkthrough: none requires a non-placeholder reason", () => {
  assert.deepEqual(check("Walkthrough: none — only renames internal props"), []);
  assert.deepEqual(check("## Walkthrough\n\nWalkthrough: none - pure CSS variable extraction"), []);
  assert.deepEqual(
    check("Walkthrough: none — extracts `<CheckoutHeader>` on `/visits/<id>` with identical DOM"),
    [],
  );
  assert.match(check("Walkthrough: none")[0], /needs a reason/);
  assert.match(check("Walkthrough: none —")[0], /needs a reason/);
  assert.match(
    check("Walkthrough: none — <why nothing looks different>")[0],
    /needs a reason/,
  );
  assert.match(check("Walkthrough: none — <fill in>")[0], /needs a reason/);
});

test("backticked JSX tags and route params pass across fields while bare angle-bracket placeholders fail", () => {
  const withCodeSpans = `## Walkthrough

**Who:** admin opening \`/visits/<id>\` on desktop.
**Setup:** \`<CheckoutHeader>\` mounted inside \`/pages/<slug>\`.

1. They navigate to \`/visits/<id>\` and verify \`<CheckoutHeader>\` renders the badge.

**Domain journeys:** none — internal \`<CheckoutHeader>\` state wiring

**Not recorded:** offline environment while testing \`<CheckoutHeader>\` on \`/visits/<id>\`
`;
  assert.deepEqual(check(withCodeSpans), []);
  const parsed = parseWalkthrough(withCodeSpans);
  assert.equal(parsed?.kind, "section");
  if (parsed?.kind === "section") {
    assert.equal(parsed.who, "admin opening `/visits/<id>` on desktop.");
    assert.equal(parsed.setup, "`<CheckoutHeader>` mounted inside `/pages/<slug>`.");
    assert.equal(
      parsed.notRecordedReason,
      "offline environment while testing `<CheckoutHeader>` on `/visits/<id>`",
    );
  }

  // Bare unquoted placeholders alongside backticked code spans still fail:
  assert.match(
    check(
      withCodeSpans.replace(
        "**Who:** admin opening `/visits/<id>` on desktop.",
        "**Who:** `<CheckoutHeader>` for <fill in>",
      ),
    )[0],
    /who/i,
  );
  assert.match(
    check(
      withCodeSpans.replace(
        "1. They navigate to `/visits/<id>` and verify `<CheckoutHeader>` renders the badge.",
        "1. Open `/visits/<id>` and <fill in>",
      ),
    )[0],
    /numbered steps/,
  );
  assert.match(
    check(
      withCodeSpans.replace(
        "**Not recorded:** offline environment while testing `<CheckoutHeader>` on `/visits/<id>`",
        "**Not recorded:** `<CheckoutHeader>` — <why>",
      ),
    )[0],
    /no recording/,
  );
});

test("the untouched pull_request_template.md fails when UI files are touched", () => {
  const template = readFileSync(
    new URL("../.github/pull_request_template.md", import.meta.url),
    "utf8",
  );
  assert.notEqual(check(template).length, 0);
  assert.equal(parseWalkthrough(template), undefined);
  assert.equal(parseWalkthrough("<!-- ## Walkthrough\n1. x -->"), undefined);
});
