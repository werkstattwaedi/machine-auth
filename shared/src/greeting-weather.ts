// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { isSameBusinessDay } from "./business-day"
import type { GreetingSettings, GreetingWeather, WeatherMeasurement } from "./greetings"

/** A measurement older than this says nothing about the weather now. */
export const WEATHER_MAX_AGE_MS = 60 * 60 * 1000

/**
 * The kinds of weather that hold at `now`. The thresholds apply here and not
 * when the measurement is stored, so a changed threshold counts at once.
 */
export function weatherKinds(
  measurement: WeatherMeasurement | null,
  thresholds: GreetingSettings["weather"],
  now: Date
): GreetingWeather[] {
  if (!measurement) return []
  const age = now.getTime() - measurement.measuredAt
  // A measurement from the far future is a broken clock or a parsing error.
  // `!(… <= …)` also catches NaN.
  if (!(Math.abs(age) <= WEATHER_MAX_AGE_MS)) return []

  const { temperatureC, maxTodayC, rain60Mm } = measurement
  const kinds: GreetingWeather[] = []
  // Without a temperature it is open whether it rains or snows.
  if (rain60Mm !== null && temperatureC !== null && rain60Mm >= thresholds.rainMm) {
    kinds.push(temperatureC <= thresholds.snowMaxC ? "snow" : "rain")
  }
  if (
    maxTodayC !== null &&
    maxTodayC >= thresholds.heatC &&
    isSameBusinessDay(new Date(measurement.measuredAt), now)
  ) {
    kinds.push("heat")
  }
  if (temperatureC !== null && temperatureC <= thresholds.frostC) kinds.push("frost")
  return kinds
}
