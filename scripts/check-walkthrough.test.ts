// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { checkWalkthrough, isUiFile, parseWalkthrough } from "./check-walkthrough.ts";

const UI = "web/apps/checkout/src/routes/index.tsx";
const PAGE = "https://claude.ai/artifact/abc";
const GOOD = `## Summary

x

## Walkthrough

**Who:** a member on their phone.
**Setup:** an open visit.

1. They pay.
2. They look at the receipt.

[Video](${PAGE})

## Test plan
`;

const check = (body: string, paths = [UI], author = "someone") => checkWalkthrough({ body, author, paths });

test("only what people see needs a walkthrough", () => {
  for (const path of [
    UI,
    "web/modules/components/app-header/app-menu.tsx",
    "web/modules/index.css",
    "web/apps/mcp/public/frame.html",
    "functions/src/invoice/build_invoice_pdf.ts",
  ]) assert.equal(isUiFile(path), true, path);
  for (const path of [
    "web/apps/checkout/src/routes/index.test.tsx",
    "web/modules/test/fixture.tsx",
    "web/apps/checkout/e2e/x.spec.ts",
    "web/modules/lib/auth.ts",
    "functions/src/invoice/correct_checkouts.ts",
    "docs/ux-review.md",
  ]) assert.equal(isUiFile(path), false, path);
  assert.deepEqual(check("nothing here", ["functions/src/index.ts"]), []);
  assert.deepEqual(check("nothing here", [UI], "dependabot[bot]"), []);
});

test("a full section passes, with a page, an upload or a picture", () => {
  assert.deepEqual(check(GOOD), []);
  assert.deepEqual(check(GOOD.replaceAll("\n", "\r\n")), []);
  assert.deepEqual(check(GOOD.replace(PAGE, "https://github.com/user-attachments/assets/1-2")), []);
  assert.deepEqual(check(GOOD.replace(`[Video](${PAGE})`, "![menu](https://example.org/a.png)")), []);
});

test("a missing section or part fails", () => {
  assert.match(check("## Summary\n\nx")[0], /no `## Walkthrough`/);
  assert.match(check(GOOD.replace("**Who:** a member on their phone.", ""))[0], /who/);
  assert.match(check(GOOD.replace("**Who:** a member on their phone.", "**Who:**"))[0], /who/);
  assert.match(check(GOOD.replace(/\d\. .*/g, ""))[0], /steps/);
  assert.match(check(GOOD.replace(PAGE, "later"))[0], /recording/);
  const unrecorded = (why: string) => check(GOOD.replace(`[Video](${PAGE})`, `**Not recorded:** ${why}`));
  assert.deepEqual(unrecorded("the capture script has no way to the PDF"), []);
  assert.match(unrecorded("<why>")[0], /recording/);
  assert.match(unrecorded("")[0], /recording/);
  // What stands in another section doesn't count.
  assert.match(check(GOOD.replace(`[Video](${PAGE})`, "") + PAGE)[0], /recording/);
});

test("none needs a reason", () => {
  assert.deepEqual(check("Walkthrough: none — only renames a component"), []);
  assert.deepEqual(check("## Walkthrough\n\nWalkthrough: none — a refactoring"), []);
  assert.match(check("Walkthrough: none")[0], /reason/);
  assert.match(check("Walkthrough: none — <why nothing looks different>")[0], /reason/);
});

test("the untouched template fails", () => {
  const template = readFileSync(new URL("../.github/pull_request_template.md", import.meta.url), "utf8");
  assert.notEqual(check(template).length, 0);
  assert.equal(parseWalkthrough(template), undefined);
  assert.equal(parseWalkthrough("<!-- ## Walkthrough\n1. x -->"), undefined);
});
