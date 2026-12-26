// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";

import { pairSteps, renderPage, type RecordedStep } from "./walkthrough-page.ts";

const step = (caption: string): RecordedStep => ({ caption, clip: `clips/${caption}.webm`, stills: [] });

test("steps are paired by caption, and one that only one version has keeps its place", () => {
  const rows = pairSteps([step("a"), step("old"), step("c")], [step("a"), step("new"), step("c")]);
  assert.deepEqual(
    rows.map((r) => [r.caption, !!r.before, !!r.after]),
    [["a", true, true], ["new", false, true], ["old", true, false], ["c", true, true]],
  );
  assert.equal(pairSteps([], [step("a")]).length, 1);
});

test("text from outside stays text", () => {
  const evil = '<img src=x onerror="alert(1)">';
  const html = renderPage(
    {
      title: evil,
      intro: evil,
      before: null,
      after: [step(evil)],
      verdict: {
        verdict: "block",
        summary: evil,
        findings: [{ level: "block", isNew: true, still: "", what: evil, why: evil, rule: null }],
        missing: [evil],
      },
      journeys: [{ id: evil, title: evil, shots: [{ file: "a.png", caption: evil }] }],
    },
    false,
  );
  assert.equal(html.includes("<img src=x"), false);
});
