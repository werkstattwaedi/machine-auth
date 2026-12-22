// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * «Vorschau» of the greeting editor (#872, ADM-26): a made-up person and
 * moment in, the greeting the kiosk would show out. The choice itself is the
 * shared `pickGreeting`; this file only builds its context and fills in the
 * texts the way the kiosk server does (functions/src/checkout/kiosk_greeting.ts).
 */

import {
  DEFAULT_GREETING_TINT,
  GREETING_LAYOUTS,
  MAX_GREETING_DAY_NUMBER,
  builtInGreeting,
  fillGreeting,
  fillGreetingIllustration,
  matchingGreetingRules,
  pickGreeting,
  workshopHour,
  type GreetingContext,
  type GreetingIllustration,
  type GreetingLayoutId,
  type GreetingRuleWithId,
  type GreetingSituation,
  type GreetingText,
  type GreetingWeather,
  type KioskGreeting,
} from "@oww/shared"

/** Same numbers as the kiosk server: `NEWCOMER_DAYS`, `TOP_WORKSHOP_MIN_DAYS`. */
const NEWCOMER_DAYS = 5
export const TOP_WORKSHOP_MIN_DAYS = 3

/** The fields as typed; numbers and dates may be empty in between. */
export interface PreviewInput {
  date: string
  time: string
  weather: GreetingWeather | null
  days: string
  topWorkshop: string | null
  situation: GreetingSituation | null
}

export const PREVIEW_PRESETS: { label: string; input: Partial<PreviewInput> }[] = [
  { label: "Stammgast", input: { topWorkshop: "holz" } },
  { label: "Neu dabei", input: { days: "2" } },
  { label: "Erstes Badge", input: { days: "0", situation: "firstBadge" } },
  { label: "Neue Mitgliedschaft", input: { days: "6", situation: "membership" } },
  { label: "10. Besuch", input: { days: "9" } },
  { label: "Welttag vom Holz", input: { date: "2027-03-21" } },
  { label: "Regen", input: { weather: "rain" } },
  { label: "Sommerabend", input: { date: "2027-07-14", time: "19:00" } },
]

export function presetInput(index: number, now: Date): PreviewInput {
  return {
    date: workshopDate(now),
    time: "14:30",
    weather: null,
    days: "40",
    topWorkshop: null,
    situation: null,
    ...PREVIEW_PRESETS[index].input,
  }
}

function workshopDate(now: Date): string {
  // en-CA prints YYYY-MM-DD, the format of a date input.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(now)
}

/** The instant at which the workshop's clock shows this, wherever the admin is. */
export function workshopInstant(date: string, time: string): Date {
  const hour = Number(time.slice(0, 2))
  const [winter, summer] = ["+01:00", "+02:00"].map(
    (offset) => new Date(`${date}T${time}:00${offset}`),
  )
  return workshopHour(summer) === hour ? summer : winter
}

export function previewDays(input: PreviewInput): number {
  const days = Math.floor(Number(input.days)) || 0
  return Math.min(Math.max(0, days), MAX_GREETING_DAY_NUMBER - 1)
}

/** Chrome's date field takes years of up to six digits, which no Date parses. */
function isDate(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date))
}

/**
 * The kiosk tells first and new badge apart by the days alone (KIO-37), so
 * the preview must not show a "first badge" to a regular.
 */
export function previewSituation(input: PreviewInput): GreetingSituation | null {
  if (input.situation !== "firstBadge" && input.situation !== "newBadge") return input.situation
  return previewDays(input) === 0 ? "firstBadge" : "newBadge"
}

/** Choosing one of the two badges brings a day count along that fits it. */
export function withSituation(
  input: PreviewInput,
  situation: GreetingSituation | null,
): PreviewInput {
  const days = previewDays(input)
  if (situation === "firstBadge" && days > 0) return { ...input, situation, days: "0" }
  if (situation === "newBadge" && days === 0) return { ...input, situation, days: "1" }
  return { ...input, situation }
}

export function previewContext(input: PreviewInput, now: Date): GreetingContext {
  const days = previewDays(input)
  return {
    userId: "preview",
    now: workshopInstant(
      isDate(input.date) ? input.date : workshopDate(now),
      /^\d{2}:\d{2}$/.test(input.time) ? input.time : "12:00",
    ),
    dayNumber: days + 1,
    situation: previewSituation(input),
    weather: input.weather ? [input.weather] : [],
    topWorkshop: days < TOP_WORKSHOP_MIN_DAYS ? null : input.topWorkshop,
  }
}

export interface PreviewResult {
  greeting: KioskGreeting
  /** The rule that appears; null = the built-in greeting. */
  winner: GreetingRuleWithId | null
  /** Every matching rule: highest rank first, the winner before its equals. */
  matching: GreetingRuleWithId[]
}

export function previewGreeting(
  input: PreviewInput,
  person: { name: string; now: Date },
  content: {
    rules: readonly GreetingRuleWithId[]
    illustrations: ReadonlyMap<string, GreetingIllustration>
    howto: string
  },
): PreviewResult {
  const ctx = previewContext(input, person.now)
  const pick = pickGreeting(ctx, content.rules)
  const first = ctx.situation === "firstBadge"
  const newcomer = ctx.dayNumber <= NEWCOMER_DAYS
  const builtIn = builtInGreeting(ctx.situation)
  const greeting = toKioskGreeting({
    layout: pick?.rule.layout ?? builtIn.layout,
    text: pick?.text ?? builtIn.text,
    illustration: pick?.rule.illustration
      ? content.illustrations.get(pick.rule.illustration)
      : undefined,
    name: person.name,
    n: ctx.dayNumber,
    howto: newcomer && !first ? content.howto : null,
    countdownSeconds: first ? null : newcomer ? 8 : 5,
  })
  const winner = pick?.rule ?? null
  const matching = matchingGreetingRules(ctx, content.rules)
  return {
    greeting,
    winner,
    // The winner always has the first rank, so moving it up keeps the order.
    matching: winner ? [winner, ...matching.filter((r) => r.id !== winner.id)] : matching,
  }
}

/** Texts and picture filled in, as the kiosk gets them. */
export function toKioskGreeting({
  layout,
  text,
  illustration,
  name,
  n,
  howto,
  countdownSeconds,
}: {
  layout: GreetingLayoutId
  /** With the stored placeholders. */
  text: GreetingText
  illustration: GreetingIllustration | undefined
  name: string
  n: number
} & Pick<KioskGreeting, "howto" | "countdownSeconds">): KioskGreeting {
  const values = { name, n }
  return {
    layout,
    title: fillGreeting(text.title, values),
    line: fillGreeting(text.line, values),
    tiles: GREETING_LAYOUTS[layout].tiles
      ? (text.tiles ?? []).map((tile) => ({
          heading: fillGreeting(tile.heading, values),
          text: fillGreeting(tile.text, values),
        }))
      : null,
    illustrationSvg: illustration ? fillGreetingIllustration(illustration.svg, values) : null,
    tint: illustration?.tint ?? DEFAULT_GREETING_TINT,
    howto,
    countdownSeconds,
  }
}
