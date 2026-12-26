// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";

import { timeline } from "./walkthrough/timeline.ts";

const at = (t: number, v: number) => ({ t, v });

test("one frame per tick at normal speed", () => {
  const frames = [...timeline([at(0, 1)], 1000, 25)];
  assert.equal(frames.length, 25);
  assert.ok(frames.every((f, i) => i === 0 || f.t > frames[i - 1].t));
});

test("a sped-up wait takes less of the video, a cut takes none", () => {
  assert.equal([...timeline([at(0, 1), at(1000, 10), at(11_000, 1)], 12_000, 25)].length, 75);
  const cut = [...timeline([at(0, 1), at(1000, Infinity), at(5000, 1)], 6000, 25)];
  assert.ok(Math.abs(cut.length - 50) <= 1);
  assert.ok(cut.every((f) => f.t <= 1000 || f.t >= 5000));
});

test("many short stretches don't add up to a drift", () => {
  const speeds = Array.from({ length: 100 }, (_, i) => at(i * 30, 1));
  assert.ok(Math.abs([...timeline(speeds, 3000, 25)].length - 75) <= 1);
});
