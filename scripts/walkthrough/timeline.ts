// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** From time `t` (ms) on, the video plays `v` times as fast; Infinity cuts. */
export interface SpeedChange {
  t: number;
  v: number;
}

/** The moments of the recording that become the frames of the video, in order. */
export function timeline(speeds: SpeedChange[], end: number, fps: number): SpeedChange[] {
  const frames: SpeedChange[] = [];
  // What a stretch leaves unfinished of its last frame goes on in the next
  // one, or many short stretches would add up to a longer video.
  let owed = 0;
  for (const [i, { t: from, v }] of speeds.entries()) {
    if (v === Infinity) continue;
    const to = speeds[i + 1]?.t ?? end;
    const every = (1000 / fps) * v;
    let t = from + owed * every;
    for (; t < to; t += every) frames.push({ t, v });
    owed = (t - to) / every;
  }
  return frames;
}
