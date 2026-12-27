// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";

import { timeline, type SpeedChange } from "./timeline.ts";

const at = (t: number, v: number): SpeedChange => ({ t, v });

test("emits one frame per tick at normal speed in strictly increasing order", () => {
  const frames = [...timeline([at(0, 1)], 1000, 25)];
  assert.equal(frames.length, 25);
  assert.ok(frames.every((f, i) => i === 0 || f.t > frames[i - 1].t));
  assert.ok(frames.every((f) => f.v === 1));
});

test("speed multipliers compress waits and Infinity cuts idle time completely", () => {
  const sped = [...timeline([at(0, 1), at(1000, 10), at(11_000, 1)], 12_000, 25)];
  assert.equal(sped.length, 75);

  const cut = [...timeline([at(0, 1), at(1000, Infinity), at(5000, 1)], 6000, 25)];
  assert.equal(cut.length, 50);
  assert.ok(cut.every((f) => f.t < 1000 || f.t >= 5000));

  // Starting in idle (Infinity) while waiting for the first interactive CLI command emits zero idle frames.
  const idleStart = [...timeline([at(0, Infinity), at(8500, 1), at(9500, Infinity)], 15_000, 25)];
  assert.equal(idleStart.length, 25);
  assert.ok(idleStart.every((f) => f.t >= 8500 && f.t < 9500));
});

test("many short stretches and repeated Infinity cuts do not drift", () => {
  const speeds = Array.from({ length: 100 }, (_, i) => at(i * 30, 1));
  assert.ok(Math.abs([...timeline(speeds, 3000, 25)].length - 75) <= 1);

  // 100 short 30ms actions separated by 500ms Infinity thinking pauses -> still 3000ms = 75 frames.
  const interactive: SpeedChange[] = [];
  let cursor = 0;
  for (let i = 0; i < 100; i++) {
    interactive.push(at(cursor, 1));
    cursor += 30;
    interactive.push(at(cursor, Infinity));
    cursor += 500;
  }
  const activeFrames = [...timeline(interactive, cursor, 25)];
  assert.ok(Math.abs(activeFrames.length - 75) <= 1);
});

test("a stretched slow-motion pause fills its intended video duration", () => {
  const frames = [...timeline([at(0, 1), at(1000, 0.04), at(1080, 1)], 2080, 25)];
  assert.ok(Math.abs(frames.length - 100) <= 1);
  assert.ok(frames.filter((f) => f.t >= 1000 && f.t < 1080).length >= 49);
});
