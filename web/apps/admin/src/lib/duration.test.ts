// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, it, expect } from "vitest"
import { Timestamp } from "firebase/firestore"
import { formatBilledDuration, formatDuration } from "./duration"

function ts(ms: number): Timestamp {
  return Timestamp.fromMillis(ms)
}

describe("formatDuration", () => {
  it("formats sub-hour durations as minutes", () => {
    expect(formatDuration(45 * 60)).toBe("45m")
  })

  it("formats hours with zero-padded minutes", () => {
    expect(formatDuration(80 * 60)).toBe("1h 20m")
    expect(formatDuration(125 * 60)).toBe("2h 05m")
  })

  it("rounds to the nearest minute", () => {
    expect(formatDuration(90)).toBe("2m") // 1.5 min
  })

  it("returns a dash for a missing or negative value", () => {
    expect(formatDuration(null)).toBe("–")
    expect(formatDuration(-1)).toBe("–")
  })
})

describe("formatBilledDuration", () => {
  it("shows the billed time, not the session length (#873)", () => {
    // 55 min logged in on the laser, 41 min of it cutting.
    expect(
      formatBilledDuration({
        startTime: ts(0),
        endTime: ts(55 * 60_000),
        billableSeconds: 41 * 60,
      }),
    ).toBe("41m")
  })

  it("falls back to the session length on a legacy record", () => {
    expect(
      formatBilledDuration({ startTime: ts(0), endTime: ts(80 * 60_000) }),
    ).toBe("1h 20m")
  })

  it("returns a dash for a running or inverted session", () => {
    expect(formatBilledDuration({ startTime: ts(0) })).toBe("–")
    expect(
      formatBilledDuration({ startTime: ts(60_000), endTime: ts(0) }),
    ).toBe("–")
  })
})
