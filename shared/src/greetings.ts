// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Kiosk greetings (#872): the shape of a greeting rule, its conditions and
 * its layouts. Content lives in Firestore; the *kinds* of conditions and
 * layouts live here, because both the kiosk and the editor need code for them.
 */

/** First badge / new badge / new membership; `undefined` for any other tap. */
export type GreetingSituation = "firstBadge" | "newBadge" | "membership"

export type GreetingWeather = "rain" | "heat" | "snow" | "frost"

/** Days are "MM-DD". A range is inclusive and may wrap the year end. */
export type GreetingDate =
  | { kind: "day"; day: string }
  | { kind: "range"; from: string; to: string }
  /** weekday 1 = Monday … 7 = Sunday, month 1–12, nth 1–5. */
  | { kind: "nthWeekday"; nth: number; weekday: number; month: number }

/** All present keys must match; a list means any of. Empty = always. */
export interface GreetingWhen {
  situation?: GreetingSituation
  /** Day number in the workshop, today included. */
  dayNumber?: number[]
  /** Full hours; `from` inclusive, `to` exclusive (1–24), from < to. */
  hour?: { from: number; to: number }
  weekday?: number[]
  date?: GreetingDate
  weather?: GreetingWeather
  /** A `WorkshopId`. */
  topWorkshop?: string
}

export type GreetingLayoutId = "standard" | "wimpel" | "steps"

export interface GreetingTile {
  heading: string
  text: string
}

/** The slots of one text. `{name}` and `{n}` are the only placeholders. */
export interface GreetingText {
  title: string
  line: string
  /** Exactly three, for the layout `steps` only. */
  tiles?: GreetingTile[]
}

export interface GreetingRule {
  name: string
  when: GreetingWhen
  /** 1 (first badge) … 7 (everyday); the smallest matching one wins. */
  rank: number
  /** How often each text counts in the daily walk; default 1. */
  weight?: number
  layout: GreetingLayoutId
  /** Id in `greeting_illustrations`, or null for no picture. */
  illustration: string | null
  texts: GreetingText[]
  active: boolean
}

export interface GreetingIllustration {
  name: string
  svg: string
  /** Wall colour behind the picture, "#rrggbb". */
  tint: string
}

export interface GreetingSettings {
  /** The newcomers' line under the greeting. */
  howto: string
  weather: {
    rainMm: number
    snowMaxC: number
    heatC: number
    frostC: number
  }
}

export interface WeatherMeasurement {
  /** Epoch ms of the latest measurement. */
  measuredAt: number
  temperatureC: number | null
  /** Highest temperature of the day so far. */
  maxTodayC: number | null
  /** Precipitation over the last 60 minutes. */
  rain60Mm: number | null
}

/** What a badge tap sends to the kiosk: everything filled in, ready to show. */
export interface KioskGreeting {
  layout: GreetingLayoutId
  title: string
  line: string
  tiles: GreetingTile[] | null
  /** SVG markup, only ever shown through an <img> data URL. */
  illustrationSvg: string | null
  tint: string
  /** The newcomers' line, or null for a regular. */
  howto: string | null
  /** Null = first badge: no countdown, "Nur ausprobiert" / "Besuch jetzt starten". */
  countdownSeconds: 5 | 8 | null
}

export const GREETING_RANKS: Record<number, string> = {
  1: "Erster Badge",
  2: "Mitgliedschaft",
  3: "Neuer Badge",
  4: "Meilensteine",
  5: "Welttage",
  6: "Wetter",
  7: "Alltag",
}

/** `titleMax`: characters of the title without its placeholders. */
export const GREETING_LAYOUTS: Record<
  GreetingLayoutId,
  { label: string; titleMax: number; tiles: boolean }
> = {
  standard: { label: "Standard", titleMax: 22, tiles: false },
  wimpel: { label: "Wimpel", titleMax: 22, tiles: false },
  steps: { label: "Erklärung", titleMax: 28, tiles: true },
}

export const DEFAULT_GREETING_TINT = "#f6edd8"

export const DEFAULT_GREETING_SETTINGS: GreetingSettings = {
  howto:
    "So funktioniert's: Beim Reinkommen badgen startet deinen Besuch. Beim Gehen nochmals badgen, dann Material erfassen und bezahlen.",
  weather: { rainMm: 0.2, snowMaxC: 1, heatC: 30, frostC: -3 },
}

/** Shown when no rule matches (KIO-41). */
export const BUILT_IN_GREETING: GreetingText = {
  title: "Hoi {name}!",
  line: "Schön, bisch da.",
}

/** Shown on a badge's first screen when no rule matches (KIO-37). */
export const BUILT_IN_FIRST_BADGE: GreetingText = {
  title: "Dein Badge funktioniert, {name}!",
  line: "So geht's ab jetzt:",
  tiles: [
    {
      heading: "Reinkommen",
      text: "Badge an den Leser halten. Dein Besuch startet nach ein paar Sekunden von selbst.",
    },
    { heading: "Werken", text: "Maschinen gibst du mit dem gleichen Badge frei." },
    { heading: "Gehen", text: "Nochmals badgen. Dann Material erfassen und bezahlen." },
  ],
}

/**
 * Fill `{name}` and `{n}`. Without a first name the placeholder goes together
 * with the space or comma before it: "Hoi {name}!" → "Hoi!".
 */
export function fillGreeting(
  text: string,
  values: { name: string; n: number }
): string {
  const name = values.name.trim()
  const named = name
    ? text.split("{name}").join(name)
    : text.replace(/,?\s*\{name\}/g, "")
  return named.split("{n}").join(String(values.n))
}
