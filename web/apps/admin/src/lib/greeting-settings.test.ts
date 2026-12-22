// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { DEFAULT_GREETING_SETTINGS, validateGreetingSettings } from "@oww/shared"
import { describeMeasurement, draftToSettings, settingsToDraft } from "./greeting-settings"

describe("greeting settings", () => {
  it("round-trip through the form", () => {
    const draft = settingsToDraft(DEFAULT_GREETING_SETTINGS)
    expect(draftToSettings(draft)).toEqual(DEFAULT_GREETING_SETTINGS)
  })

  it("an emptied field is a missing number, not zero", () => {
    const draft = settingsToDraft(DEFAULT_GREETING_SETTINGS)
    draft.weather.snowMaxC = ""
    const checked = validateGreetingSettings(draftToSettings(draft))
    expect(checked.ok ? [] : checked.problems.map((p) => p.path)).toEqual(["weather.snowMaxC"])
  })

  it.each([
    ["0,5", 0.5],
    ["0.5", 0.5],
    [" -3 ", -3],
    ["1,0,5", NaN],
    ["1e1", NaN],
    ["-", NaN],
  ])("reads the number %j as %d", (text, value) => {
    const draft = settingsToDraft(DEFAULT_GREETING_SETTINGS)
    draft.weather.rainMm = text
    expect(draftToSettings(draft).weather.rainMm).toBe(value)
  })

  it("tells a measurement of today from an old one", () => {
    const weather = {
      measuredAt: Date.parse("2026-12-22T22:10:00Z"),
      fetchedAt: null,
      attemptedAt: 0,
      temperatureC: 3.1,
      maxTodayC: null,
      rain60Mm: 0,
    }
    const now = new Date("2026-12-22T22:30:00Z")
    expect(describeMeasurement(weather, now)).toMatch(/ 23:10 Uhr: 3\.1 °C, 0 mm$/)
    const later = new Date("2026-12-25T10:00:00Z")
    expect(describeMeasurement(weather, later)).toContain("22.12.2026, 23:10")
    expect(describeMeasurement({ ...weather, measuredAt: null }, now)).not.toContain("Uhr")
    expect(describeMeasurement(null, now)).not.toContain("Uhr")
  })
})
