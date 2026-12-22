// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_GREETING_SETTINGS,
  isGreetingDocId,
  validateGreetingIllustrationMeta,
  validateGreetingRule,
  validateGreetingSettings,
} from "@oww/shared";

import {
  compileIllustrations,
  illustrationIndex,
  ILLUSTRATIONS_DIR,
} from "./compile-greeting-illustrations.ts";
import { cleanGreetingSvg } from "../functions/src/greetings/svg_clean.ts";
import { loadGreetingSeed } from "./seed-greetings.ts";

const { rules, illustrations } = loadGreetingSeed();
const rule = (id: string) => {
  const found = rules.get(id);
  assert.ok(found, id);
  return found;
};

test("the catalog becomes 45 rules with 72 texts, and 28 pictures", () => {
  assert.equal(rules.size, 45);
  assert.equal([...rules.values()].flatMap((r) => r.texts).length, 72);
  assert.equal(illustrations.size, 28);
});

// The editor saves through the same checks: a seed they refuse could be shown
// but not edited.
test("the editor would accept every rule, unchanged", () => {
  for (const [id, r] of rules) {
    assert.ok(isGreetingDocId(id), id);
    assert.deepEqual(validateGreetingRule(r), { ok: true, value: r }, id);
    assert.ok(r.illustration && illustrations.has(r.illustration), id);
  }
});

test("the editor would accept the settings and every picture", () => {
  assert.deepEqual(validateGreetingSettings(DEFAULT_GREETING_SETTINGS), {
    ok: true,
    value: DEFAULT_GREETING_SETTINGS,
  });
  for (const [id, { name, tint, svg }] of illustrations) {
    assert.ok(isGreetingDocId(id), id);
    assert.deepEqual(
      validateGreetingIllustrationMeta({ name, tint }),
      { ok: true, value: { name, tint } },
      id
    );
    // The editor cuts out editor notes; ours have none to lose.
    assert.deepEqual(cleanGreetingSvg(svg), { ok: true, svg }, id);
  }
});

test("only the fallback rule matches always", () => {
  const always = [...rules].filter(([, r]) => Object.keys(r.when).length === 0);
  assert.deepEqual(always.map(([id]) => id), ["default"]);
});

test("the catalog's conditions map to the rule vocabulary", () => {
  assert.deepEqual(rule("first-badge").when, { situation: "firstBadge" });
  assert.equal(rule("first-badge").rank, 1);
  assert.deepEqual(rule("new-badge").when, { situation: "newBadge" });
  assert.deepEqual(rule("milestone-10").when, { dayNumber: [10, 25] });
  // Inclusive 5–8 in the catalog; an open end runs to midnight.
  assert.deepEqual(rule("early").when, { hour: { from: 5, to: 9 } });
  assert.deepEqual(rule("friday").when, { weekday: [5], hour: { from: 15, to: 24 } });
  assert.deepEqual(rule("day-holz").when, { date: { kind: "day", day: "03-21" } });
  assert.deepEqual(rule("day-stricken").when, {
    date: { kind: "nthWeekday", nth: 2, weekday: 6, month: 6 },
  });
  assert.deepEqual(rule("spring").when, { date: { kind: "range", from: "03-20", to: "05-31" } });
  assert.equal(rule("holz").weight, 2);
  assert.equal(rule("default").weight, undefined);
});

test("World Craft Day waits for its date", () => {
  const off = [...rules].filter(([, r]) => !r.active).map(([id]) => id);
  assert.deepEqual(off, ["day-handwerk"]);
});

test("the committed pictures are what motive.html compiles to", () => {
  const pictures = compileIllustrations();
  const committed = (file: string) => readFileSync(join(ILLUSTRATIONS_DIR, file), "utf8");
  const hint = "run scripts/compile-greeting-illustrations.ts";
  assert.deepEqual(
    readdirSync(ILLUSTRATIONS_DIR).sort(),
    ["index.json", ...pictures.map((p) => `${p.id}.svg`)].sort()
  );
  assert.equal(committed("index.json"), illustrationIndex(pictures), hint);
  for (const { id, svg } of pictures) assert.ok(committed(`${id}.svg`) === svg, `${id}: ${hint}`);
});

// An <img> can't load the app's fonts: any other text would show in a fallback.
test("lettering is outlined, only the milestone's number stays text", () => {
  const withText = [...illustrations].filter(([, { svg }]) => svg.includes("<text"));
  assert.deepEqual(withText.map(([id]) => id), ["milestone"]);
});

test("only the milestone picture has a placeholder, inside its text", () => {
  for (const [id, { svg }] of illustrations) {
    const slots = svg.match(/\{n\}/g)?.length ?? 0;
    assert.equal(slots, id === "milestone" ? 1 : 0, id);
  }
  assert.match(illustrations.get("milestone")!.svg, /<text [^>]*>\{n\}<\/text>/);
});
