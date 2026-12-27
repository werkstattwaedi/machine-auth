// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** From time `t` (ms) on, the video plays `v` times as fast; `Infinity` cuts idle time completely. */
export type SpeedChange = {
  t: number;
  v: number;
};

/**
 * Yields the moments of the recording that become the frames of the video, in order.
 * Unfinished fractional frame progress (`owed`) carries into the next non-cut stretch
 * so many short stretches never accumulate drift.
 */
export function* timeline(
  speeds: SpeedChange[],
  end: number,
  fps: number,
): Generator<{ t: number; v: number }> {
  let owed = 0;
  for (const [i, { t: from, v }] of speeds.entries()) {
    if (v === Infinity || v <= 0) continue;
    const to = Math.min(speeds[i + 1]?.t ?? end, end);
    if (to <= from) continue;
    const every = (1000 / fps) * v;
    let t = from + owed * every;
    for (; t < to; t += every) {
      yield { t, v };
    }
    owed = (t - to) / every;
  }
}
