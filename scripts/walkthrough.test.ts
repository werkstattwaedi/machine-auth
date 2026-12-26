// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nextRequest } from "./walkthrough/control.ts";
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

test("a stretched moment fills its time in the video", () => {
  const frames = [...timeline([at(0, 1), at(1000, 0.04), at(1080, 1)], 2080, 25)];
  assert.ok(Math.abs(frames.length - 100) <= 1);
  assert.ok(frames.filter((f) => f.t >= 1000 && f.t < 1080).length >= 49);
});

test("the control files: each version sees a request once, also a late one", () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-control-"));
  const again = (word: string, second: number) => {
    writeFileSync(join(dir, "again"), word);
    utimesSync(join(dir, "again"), second, second);
  };
  try {
    assert.deepEqual(nextRequest(dir, 0), { kind: "none" });
    again("", 10);
    assert.deepEqual(nextRequest(dir, 0), { kind: "none" });
    again("video\n", 10);
    assert.deepEqual(nextRequest(dir, 0), { kind: "take", stills: false, stamp: 10_000 });
    assert.deepEqual(nextRequest(dir, 10_000), { kind: "none" });
    again("stills\n", 20);
    assert.deepEqual(nextRequest(dir, 10_000), { kind: "take", stills: true, stamp: 20_000 });
    again("vidoe\n", 30);
    assert.deepEqual(nextRequest(dir, 20_000), { kind: "unknown", word: "vidoe", stamp: 30_000 });
    writeFileSync(join(dir, "stop"), "");
    assert.deepEqual(nextRequest(dir, 0), { kind: "stop" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
