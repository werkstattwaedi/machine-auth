// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { weatherKinds } from "./greeting-weather"
import { DEFAULT_GREETING_SETTINGS, type WeatherMeasurement } from "./greetings"

const NOW = new Date("2026-07-06T14:00:00Z")
const MINUTE = 60_000
const THRESHOLDS = DEFAULT_GREETING_SETTINGS.weather

function kinds(over: Partial<WeatherMeasurement>, now = NOW) {
  return weatherKinds(
    { measuredAt: NOW.getTime(), temperatureC: 15, maxTodayC: 20, rain60Mm: 0, ...over },
    THRESHOLDS,
    now
  )
}

describe("weatherKinds", () => {
  it.each([
    ["mild and dry", {}, []],
    ["rain below", { rain60Mm: 0.1 }, []],
    ["rain at", { rain60Mm: 0.2 }, ["rain"]],
    ["just above the snow limit", { rain60Mm: 0.2, temperatureC: 1.1 }, ["rain"]],
    ["at the snow limit", { rain60Mm: 0.2, temperatureC: 1 }, ["snow"]],
    ["precipitation without a temperature", { rain60Mm: 5, temperatureC: null }, []],
    ["heat below", { maxTodayC: 29.9 }, []],
    ["heat at", { maxTodayC: 30 }, ["heat"]],
    ["frost above", { temperatureC: -2.9 }, []],
    ["frost at", { temperatureC: -3 }, ["frost"]],
    ["snow and frost", { temperatureC: -5, rain60Mm: 1 }, ["snow", "frost"]],
    ["no values", { temperatureC: null, maxTodayC: null, rain60Mm: null }, []],
  ])("%s", (_name, over, expected) => {
    expect(kinds(over)).toEqual(expected)
  })

  it("ignores a measurement over an hour old, or from the future", () => {
    const rain = { rain60Mm: 3 }
    expect(kinds(rain, new Date(NOW.getTime() + 60 * MINUTE))).toEqual(["rain"])
    expect(kinds(rain, new Date(NOW.getTime() + 61 * MINUTE))).toEqual([])
    expect(kinds(rain, new Date(NOW.getTime() - 61 * MINUTE))).toEqual([])
    expect(kinds({ ...rain, measuredAt: NaN })).toEqual([])
    expect(weatherKinds(null, THRESHOLDS, NOW)).toEqual([])
  })

  it("doesn't carry yesterday's heat into the new day", () => {
    const measuredAt = new Date("2026-07-07T00:50:00Z").getTime() // 02:50 in Zurich
    expect(kinds({ measuredAt, maxTodayC: 31 }, new Date("2026-07-07T00:55:00Z"))).toEqual(["heat"])
    expect(kinds({ measuredAt, maxTodayC: 31 }, new Date("2026-07-07T01:05:00Z"))).toEqual([])
  })
})
