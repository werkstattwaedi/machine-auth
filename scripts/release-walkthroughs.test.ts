// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";

import { mergedPrs, report } from "./release-walkthroughs.ts";

test("finds merged and squashed pull requests, oldest first and once each", () => {
  const log = [
    "ccc3 Merge pull request #12 from org/feat/b",
    "bbb9 Merge remote-tracking branch 'origin/main' into feat/b",
    "bbb2 fix(web): something (#11)",
    "bbb1 fix: mentions #99 only",
    "aaa1 Merge pull request #10 from org/feat/a",
  ].join("\n");
  assert.deepEqual(mergedPrs(log), [
    { sha: "aaa1", number: 10 },
    { sha: "bbb2", number: 11 },
    { sha: "ccc3", number: 12 },
  ]);
  assert.deepEqual(mergedPrs(""), []);
});

test("a UI change without a walkthrough is not lost", () => {
  const text = report(
    [
      { number: 1, title: "Pay online", walkthrough: { kind: "section", text: "1. They pay." }, ui: ["a.tsx"] },
      { number: 2, title: "Old change", walkthrough: undefined, ui: ["b.tsx"] },
      { number: 3, title: "Server only", walkthrough: undefined, ui: [] },
      { number: 4, title: "Rename", walkthrough: { kind: "none", reason: "same screens" }, ui: ["c.tsx"] },
    ],
    "deploy/prod/firebase/1",
  );
  assert.match(text, /#1 Pay online\n\n1\. They pay\./);
  assert.match(text, /no walkthrough\n\n- #2 Old change \(b\.tsx\)/);
  assert.match(text, /- #4 Rename: same screens/);
  assert.doesNotMatch(text, /Server only/);
});
