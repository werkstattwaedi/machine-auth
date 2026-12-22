// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { isSameBusinessDay, type GreetingSettings } from "@oww/shared"
import type { GreetingWeatherDoc } from "@modules/lib/firestore-entities"

export type WeatherKey = keyof GreetingSettings["weather"]

/** Numbers as typed: "" and "-" are steps on the way to one. */
export interface SettingsDraft {
  howto: string
  weather: Record<WeatherKey, string>
}

export function settingsToDraft({ howto, weather }: GreetingSettings): SettingsDraft {
  return {
    howto,
    weather: {
      rainMm: String(weather.rainMm),
      snowMaxC: String(weather.snowMaxC),
      heatC: String(weather.heatC),
      frostC: String(weather.frostC),
    },
  }
}

export function draftToSettings({ howto, weather }: SettingsDraft): GreetingSettings {
  // Comma or point, whatever the browser's language. Number() alone would
  // read "" as 0, a valid snow limit.
  const number = (text: string) =>
    /^\s*[-+]?\d+([.,]\d+)?\s*$/.test(text) ? Number(text.replace(",", ".")) : NaN
  return {
    howto,
    weather: {
      rainMm: number(weather.rainMm),
      snowMaxC: number(weather.snowMaxC),
      heatC: number(weather.heatC),
      frostC: number(weather.frostC),
    },
  }
}

const inWorkshop = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", ...options })
const time = inWorkshop({ hour: "2-digit", minute: "2-digit" })
const date = inWorkshop({ day: "2-digit", month: "2-digit", year: "numeric" })

/** The line about the last measurement; the server fetches one per tap at most. */
export function describeMeasurement(weather: GreetingWeatherDoc | null, now: Date): string {
  if (!weather || weather.measuredAt === null) return "Station Wädenswil, noch keine Messung"
  const at = new Date(weather.measuredAt)
  const day = isSameBusinessDay(at, now) ? "" : `${date.format(at)}, `
  const values = [
    weather.temperatureC === null ? null : `${weather.temperatureC} °C`,
    weather.rain60Mm === null ? null : `${weather.rain60Mm} mm`,
  ].filter(Boolean)
  return `Station Wädenswil, letzte Messung ${day}${time.format(at)} Uhr${
    values.length ? `: ${values.join(", ")}` : ""
  }`
}
