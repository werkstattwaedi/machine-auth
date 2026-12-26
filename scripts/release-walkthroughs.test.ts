// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";

import { inRange, report } from "./release-walkthroughs.ts";

test("takes the pull requests whose merge is in the range, oldest first", () => {
  const pr = (number: number, oid: string | null) => ({
    number,
    title: "",
    body: "",
    mergeCommit: oid ? { oid } : null,
  });
  // git rev-list prints the newest first.
  const found = inRange([pr(3, "c"), pr(1, "a"), pr(9, "before the deploy"), pr(8, null)], ["c", "b", "a"]);
  assert.deepEqual(found.map((p) => p.number), [1, 3]);
  assert.deepEqual(inRange([pr(1, "a")], [""]), []);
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
