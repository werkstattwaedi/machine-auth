// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Which greeting a person gets at the kiosk (#872, KIO-39): the condition
 * vocabulary with its matchers and German sentences, and the pick itself.
 *
 * Used by the kiosk server on every tap and by the editor's preview. Stored
 * rules are treated as untrusted: one written by a newer build (or by hand)
 * must drop out of the pick, never throw at a badge tap.
 */

import { businessDayKey, workshopHour } from "./business-day"
import { hasOwn, isIntegerIn, isPlainObject } from "./greeting-util"
import {
  BUILT_IN_FIRST_BADGE,
  BUILT_IN_GREETING,
  GREETING_LAYOUTS,
  type GreetingDate,
  type GreetingLayoutId,
  type GreetingRule,
  type GreetingSituation,
  type GreetingText,
  type GreetingWeather,
  type GreetingWhen,
} from "./greetings"
import { WORKSHOP_LABELS, isWorkshopId } from "./workshop"

/** What is known about a person at the moment of the tap. */
export interface GreetingContext {
  userId: string
  now: Date
  /** Day number in the workshop, today included (1 = first day). */
  dayNumber: number
  situation?: GreetingSituation | null
  /** Every kind that holds right now, see `weatherKinds`. */
  weather: readonly GreetingWeather[]
  /** A `WorkshopId`, or null while it is unknown. */
  topWorkshop?: string | null
}

/** A rule together with its document id, the shape `useCollection` returns. */
export type GreetingRuleWithId = GreetingRule & { id: string }

export interface GreetingPick {
  rule: GreetingRuleWithId
  text: GreetingText
  /** Position of `text` in `rule.texts`. */
  textIndex: number
}

export const GREETING_SITUATION_LABELS: Record<GreetingSituation, string> = {
  firstBadge: "Erster Badge, noch nie in der Werkstatt",
  newBadge: "Neuer Badge",
  membership: "Mitgliedschaft neu aktiv",
}

export const GREETING_WEATHER_LABELS: Record<GreetingWeather, string> = {
  rain: "Regen",
  heat: "Hitze",
  snow: "Schnee",
  frost: "Frost",
}

/** In the order a sentence names them. */
export const GREETING_CONDITION_LABELS: Record<keyof GreetingWhen, string> = {
  situation: "Anlass",
  dayNumber: "Besuchstag",
  date: "Datum",
  weekday: "Wochentag",
  hour: "Uhrzeit",
  weather: "Wetter",
  topWorkshop: "Werkstatt",
}

const WEEKDAYS = [
  "Montag",
  "Dienstag",
  "Mittwoch",
  "Donnerstag",
  "Freitag",
  "Samstag",
  "Sonntag",
]

const MONTHS = [
  "Januar",
  "Februar",
  "März",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Dezember",
]

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

export const MAX_GREETING_RANK = 7
export const MAX_GREETING_WEIGHT = 10
export const MAX_GREETING_DAY_NUMBER = 10_000
const MAX_DAY_NUMBERS = 50

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => hasOwn(value, key))
  )
}

function isIntegerList(value: unknown, min: number, max: number, maxLength: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.every((entry) => isIntegerIn(entry, min, max))
  )
}

/** "MM-DD" of a day that exists in a leap year, so "02-29" is valid. */
export function isMonthDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{2}-\d{2}$/.test(value)) return false
  const month = Number(value.slice(0, 2))
  const day = Number(value.slice(3))
  return month >= 1 && month <= 12 && day >= 1 && day <= DAYS_IN_MONTH[month - 1]
}

function isGreetingDate(value: unknown): value is GreetingDate {
  if (!isPlainObject(value)) return false
  switch (value.kind) {
    case "day":
      return hasExactKeys(value, ["kind", "day"]) && isMonthDay(value.day)
    case "range":
      return (
        hasExactKeys(value, ["kind", "from", "to"]) &&
        isMonthDay(value.from) &&
        isMonthDay(value.to)
      )
    case "nthWeekday":
      return (
        hasExactKeys(value, ["kind", "nth", "weekday", "month"]) &&
        isIntegerIn(value.nth, 1, 5) &&
        isIntegerIn(value.weekday, 1, 7) &&
        isIntegerIn(value.month, 1, 12)
      )
    default:
      return false
  }
}

/** The moment as the conditions see it. */
interface Moment {
  /** "MM-DD" of the business day: a visit at 01:00 belongs to the evening before. */
  monthDay: string
  /** 1 = Monday … 7 = Sunday, of the business day. */
  weekday: number
  /** 0–23 on the clock on the wall, not shifted. */
  hour: number
}

function momentOf(now: Date): Moment {
  const key = businessDayKey(now)
  const weekday = new Date(`${key}T12:00:00Z`).getUTCDay()
  return { monthDay: key.slice(5), weekday: weekday === 0 ? 7 : weekday, hour: workshopHour(now) }
}

function matchesDate(date: GreetingDate, { monthDay, weekday }: Moment): boolean {
  switch (date.kind) {
    case "day":
      return monthDay === date.day
    case "range":
      return date.from <= date.to
        ? monthDay >= date.from && monthDay <= date.to
        : monthDay >= date.from || monthDay <= date.to
    case "nthWeekday":
      return (
        Number(monthDay.slice(0, 2)) === date.month &&
        weekday === date.weekday &&
        Math.ceil(Number(monthDay.slice(3)) / 7) === date.nth
      )
  }
}

/**
 * Whether some badge tap could match both. Different weathers count as
 * possible together: it can snow in the frost.
 */
export function greetingsCanMeet(a: GreetingWhen, b: GreetingWhen): boolean {
  const onFirstBadge = (when: GreetingWhen) => when.situation === "firstBadge"
  // On a badge's first screen the others take no part (`matchingGreetingRules`).
  if (onFirstBadge(a) !== onFirstBadge(b)) return false
  const same = <T>(x: T | undefined, y: T | undefined) =>
    x === undefined || y === undefined || x === y
  const common = (x: number[] | undefined, y: number[] | undefined) =>
    !x || !y || x.some((entry) => y.includes(entry))
  return (
    same(a.situation, b.situation) &&
    same(a.topWorkshop, b.topWorkshop) &&
    common(a.dayNumber, b.dayNumber) &&
    (!a.hour || !b.hour || (a.hour.from < b.hour.to && b.hour.from < a.hour.to)) &&
    haveCommonDay(a, b)
  )
}

/** Over the years every date falls on every weekday. */
function haveCommonDay(a: GreetingWhen, b: GreetingWhen): boolean {
  const dates = [a.date, b.date].filter((date) => date !== undefined)
  const weekdays = [1, 2, 3, 4, 5, 6, 7].filter(
    (day) => [a.weekday, b.weekday].every((list) => !list || list.includes(day))
  )
  if (weekdays.length === 0) return false
  if (dates.length === 0) return true
  return DAYS_IN_MONTH.some((days, month) =>
    Array.from({ length: days }, (_, day) => day + 1).some((day) => {
      const monthDay = [month + 1, day].map((part) => String(part).padStart(2, "0")).join("-")
      return weekdays.some((weekday) =>
        dates.every((date) => matchesDate(date, { monthDay, weekday, hour: 0 }))
      )
    })
  )
}

/** "a, b oder c" */
function anyOf(parts: string[]): string {
  if (parts.length < 2) return parts.join("")
  return `${parts.slice(0, -1).join(", ")} oder ${parts[parts.length - 1]}`
}

function formatMonthDay(monthDay: string): string {
  return `${Number(monthDay.slice(3))}. ${MONTHS[Number(monthDay.slice(0, 2)) - 1]}`
}

function describeDate(date: GreetingDate): string {
  switch (date.kind) {
    case "day":
      return formatMonthDay(date.day)
    case "range":
      return `${formatMonthDay(date.from)} bis ${formatMonthDay(date.to)}`
    case "nthWeekday":
      return `${date.nth}. ${WEEKDAYS[date.weekday - 1]} im ${MONTHS[date.month - 1]}`
  }
}

function describeWeekdays(weekdays: number[]): string {
  const sorted = [...new Set(weekdays)].sort((a, b) => a - b)
  const consecutive = sorted.every((day, i) => i === 0 || day === sorted[i - 1] + 1)
  if (sorted.length > 2 && consecutive) {
    return `${WEEKDAYS[sorted[0] - 1]} bis ${WEEKDAYS[sorted[sorted.length - 1] - 1]}`
  }
  return anyOf(sorted.map((day) => WEEKDAYS[day - 1]))
}

interface Condition<T> {
  isValid(value: unknown): value is T
  /** What is wrong with an invalid value, for the editor. */
  hint: string | ((value: unknown) => string)
  matches(value: T, ctx: GreetingContext, moment: Moment): boolean
  describe(value: T): string
}

const CONDITIONS: {
  [K in keyof GreetingWhen]-?: Condition<NonNullable<GreetingWhen[K]>>
} = {
  situation: {
    isValid: (value): value is GreetingSituation =>
      typeof value === "string" && hasOwn(GREETING_SITUATION_LABELS, value),
    hint: "Diesen Anlass gibt es nicht",
    matches: (value, ctx) => ctx.situation === value,
    describe: (value) => GREETING_SITUATION_LABELS[value],
  },
  dayNumber: {
    isValid: (value): value is number[] =>
      isIntegerList(value, 1, MAX_GREETING_DAY_NUMBER, MAX_DAY_NUMBERS),
    hint: (value) =>
      Array.isArray(value) && value.length > MAX_DAY_NUMBERS
        ? `Höchstens ${MAX_DAY_NUMBERS} Zahlen angeben`
        : "Ganze Zahlen von 1 bis 10'000 angeben",
    matches: (value, ctx) => value.includes(ctx.dayNumber),
    describe: (value) => `${anyOf(value.map((n) => `${n}.`))} Tag in der Werkstatt`,
  },
  date: {
    isValid: isGreetingDate,
    hint: "Dieses Datum gibt es nicht",
    matches: (value, _ctx, moment) => matchesDate(value, moment),
    describe: describeDate,
  },
  weekday: {
    isValid: (value): value is number[] => isIntegerList(value, 1, 7, 7),
    hint: "Mindestens einen Wochentag wählen",
    matches: (value, _ctx, moment) => value.includes(moment.weekday),
    describe: describeWeekdays,
  },
  hour: {
    isValid: (value): value is { from: number; to: number } =>
      isPlainObject(value) &&
      hasExactKeys(value, ["from", "to"]) &&
      isIntegerIn(value.from, 0, 23) &&
      isIntegerIn(value.to, 1, 24) &&
      value.from < value.to,
    hint: "Volle Stunden angeben; das Ende muss nach dem Anfang liegen",
    matches: (value, _ctx, moment) => moment.hour >= value.from && moment.hour < value.to,
    describe: (value) => `${value.from} bis ${value.to} Uhr`,
  },
  weather: {
    isValid: (value): value is GreetingWeather =>
      typeof value === "string" && hasOwn(GREETING_WEATHER_LABELS, value),
    hint: "Dieses Wetter gibt es nicht",
    matches: (value, ctx) => ctx.weather.includes(value),
    describe: (value) => GREETING_WEATHER_LABELS[value],
  },
  topWorkshop: {
    isValid: (value): value is string => typeof value === "string" && isWorkshopId(value),
    hint: "Diese Werkstatt gibt es nicht",
    matches: (value, ctx) => ctx.topWorkshop === value,
    describe: (value) =>
      `meistens in ${isWorkshopId(value) ? WORKSHOP_LABELS[value] : value}`,
  },
}

function conditionFor(key: string): Condition<unknown> | null {
  return hasOwn(CONDITIONS, key)
    ? (CONDITIONS[key as keyof GreetingWhen] as Condition<unknown>)
    : null
}

/** A condition this build can't evaluate, or null. */
export function greetingConditionProblem(key: string, value: unknown): string | null {
  const condition = conditionFor(key)
  if (!condition) return `Die Bedingung «${key}» gibt es nicht`
  if (condition.isValid(value)) return null
  const hint = typeof condition.hint === "string" ? condition.hint : condition.hint(value)
  return `${GREETING_CONDITION_LABELS[key as keyof GreetingWhen]}: ${hint}`
}

/** All conditions hold. An unknown or malformed one never does. */
export function matchesGreetingWhen(when: unknown, ctx: GreetingContext): boolean {
  return matchesAt(when, ctx, momentOf(ctx.now))
}

/** With the moment worked out by the caller: time zones are slow, rules many. */
function matchesAt(when: unknown, ctx: GreetingContext, moment: Moment): boolean {
  if (!isPlainObject(when)) return false
  return Object.keys(when).every((key) => {
    const condition = conditionFor(key)
    const value = when[key]
    return condition !== null && condition.isValid(value) && condition.matches(value, ctx, moment)
  })
}

/** "Samstag · 9 bis 11 Uhr"; "Immer" without conditions. Never throws. */
export function describeGreetingWhen(when: unknown): string {
  if (!isPlainObject(when)) return "Unbekannte Bedingung"
  const keys = Object.keys(when)
  if (keys.length === 0) return "Immer"
  const known = Object.keys(GREETING_CONDITION_LABELS).filter((key) => hasOwn(when, key))
  const parts = known.map((key) => {
    const value = when[key]
    const condition = conditionFor(key)
    if (condition?.isValid(value)) return condition.describe(value)
    const label = GREETING_CONDITION_LABELS[key as keyof GreetingWhen]
    // The editor reads a rule back while its list is still empty.
    return `${label} ${Array.isArray(value) && value.length === 0 ? "fehlt" : "ungültig"}`
  })
  const unknown = keys
    .filter((key) => !conditionFor(key))
    .map((key) => `unbekannte Bedingung «${key}»`)
  return [...parts, ...unknown].join(" · ")
}

/** `{…}` that isn't one of the two placeholders, or null. */
export function unknownGreetingPlaceholder(text: string): string | null {
  const found = text.match(/\{[^}]*\}?/g) ?? []
  return found.find((part) => part !== "{name}" && part !== "{n}") ?? null
}

function isShowable(value: unknown): value is string {
  return typeof value === "string" && unknownGreetingPlaceholder(value) === null
}

function isShowableText(value: unknown, layout: GreetingLayoutId): value is GreetingText {
  if (!isPlainObject(value) || !isShowable(value.title) || !isShowable(value.line)) return false
  if (!GREETING_LAYOUTS[layout].tiles) return true
  return (
    Array.isArray(value.tiles) &&
    value.tiles.length === 3 &&
    value.tiles.every(
      (tile) => isPlainObject(tile) && isShowable(tile.heading) && isShowable(tile.text)
    )
  )
}

/**
 * Whether this build understands a stored rule completely (ADM-24). One it
 * doesn't is marked in the admin app and never shown at the kiosk. Lengths
 * are not looked at: a tightened budget must not make live greetings vanish.
 */
export function isKnownGreetingRule(rule: unknown): rule is GreetingRule {
  if (!isPlainObject(rule)) return false
  const { when, layout, texts, rank, weight, illustration, active } = rule
  if (!isPlainObject(when)) return false
  if (Object.keys(when).some((key) => greetingConditionProblem(key, when[key]) !== null)) {
    return false
  }
  if (typeof layout !== "string" || !hasOwn(GREETING_LAYOUTS, layout)) return false
  return (
    typeof active === "boolean" &&
    isIntegerIn(rank, 1, MAX_GREETING_RANK) &&
    (weight === undefined || isIntegerIn(weight, 1, MAX_GREETING_WEIGHT)) &&
    (illustration === null || typeof illustration === "string") &&
    Array.isArray(texts) &&
    texts.length > 0 &&
    texts.every((text) => isShowableText(text, layout as GreetingLayoutId))
  )
}

/**
 * Every active rule that matches, the winning rank first — the ones after it
 * are the competitors the editor's preview lists.
 *
 * On a badge's first screen only rules written for it take part. An everyday
 * «Los gaht's!» would match too once the first-badge rule is switched off,
 * and the newcomer would never learn how a visit starts (KIO-37).
 */
export function matchingGreetingRules(
  ctx: GreetingContext,
  rules: readonly GreetingRuleWithId[]
): GreetingRuleWithId[] {
  const moment = momentOf(ctx.now)
  return rules
    .filter(
      (rule) =>
        isKnownGreetingRule(rule) &&
        rule.active &&
        (ctx.situation !== "firstBadge" || rule.when.situation === "firstBadge") &&
        matchesAt(rule.when, ctx, moment)
    )
    .sort((a, b) => a.rank - b.rank || compareStrings(a.id, b.id))
}

/**
 * The greeting for this person now, or null when no rule matches. Depends
 * only on the person, the day number and the rules that match, so a second
 * tap shows the same text unless another rule matches by then (another hour,
 * other weather).
 *
 * Two visits in a row differ. Walking through the matching texts would only
 * do that while the same rules match, which hours and weekdays keep changing.
 * So each person's texts are split into two halves once, over all rules of
 * the rank, for odd and for even days. What is left are days on which every
 * matching text is in the other half.
 */
export function pickGreeting(
  ctx: GreetingContext,
  rules: readonly GreetingRuleWithId[]
): GreetingPick | null {
  const matching = matchingGreetingRules(ctx, rules)
  if (matching.length === 0) return null
  const { rank } = matching[0]
  const ids = new Set(matching.filter((rule) => rule.rank === rank).map((rule) => rule.id))
  const slots = splitForPerson(
    ctx.userId,
    rules.filter((rule) => isKnownGreetingRule(rule) && rule.active && rule.rank === rank)
  ).filter((slot) => ids.has(slot.pick.rule.id))

  const day = Math.abs(Math.trunc(ctx.dayNumber))
  const todays = slots.filter((slot) => slot.half === day % 2)
  if (todays.length > 0 && todays.length < slots.length) {
    const walk = deal(todays)
    return walk[Math.floor(day / 2) % walk.length]
  }
  const walk = deal(withoutDominant(slots))
  return walk[day % walk.length]
}

/** What to show when `pickGreeting` finds nothing (KIO-37, KIO-41). */
export function builtInGreeting(situation: GreetingSituation | null | undefined): {
  layout: GreetingLayoutId
  text: GreetingText
} {
  return situation === "firstBadge"
    ? { layout: "steps", text: BUILT_IN_FIRST_BADGE }
    : { layout: "standard", text: BUILT_IN_GREETING }
}

/** One text of a rule in a person's order. */
interface Slot {
  pick: GreetingPick
  key: string
  hash: number
  weight: number
  half: 0 | 1
}

/**
 * The texts of `rules` in halves of about the same weight. A rule's own texts
 * alternate between them: they match together, so whenever a rule with two
 * texts matches, both halves have one.
 */
function splitForPerson(userId: string, rules: GreetingRuleWithId[]): Slot[] {
  const hashed = rules
    .map((rule) => ({ rule, hash: hashString(`${userId}/${rule.id}`) }))
    .sort((a, b) => a.hash - b.hash || compareStrings(a.rule.id, b.rule.id))
  const total = [0, 0]
  return hashed.flatMap(({ rule, hash }) => {
    const weight = rule.weight ?? 1
    let half = (total[0] === total[1] ? hash % 2 : total[0] < total[1] ? 0 : 1) as 0 | 1
    return rule.texts.map((text, textIndex) => {
      const key = `${rule.id}#${textIndex}`
      const slot = {
        pick: { rule, text, textIndex },
        key,
        hash: hashString(`${userId}/${key}`),
        weight,
        half,
      }
      total[half] += weight
      half = half === 0 ? 1 : 0
      return slot
    })
  })
}

/** A text heavier than all others together would have to follow itself. */
function withoutDominant(slots: Slot[]): Slot[] {
  const total = slots.reduce((sum, slot) => sum + slot.weight, 0)
  return slots.map((slot) => ({
    ...slot,
    weight: Math.max(1, Math.min(slot.weight, total - slot.weight)),
  }))
}

/**
 * The person's order through `slots`: a text with weight w stands in it w
 * times, never next to itself (the end wraps to the start) unless it is
 * dominant.
 */
function deal(slots: Slot[]): GreetingPick[] {
  // Dealing the copies, heaviest first, onto every second position and then
  // onto the gaps is what keeps the copies of one text apart.
  const copies = [...slots]
    .sort((a, b) => b.weight - a.weight || a.hash - b.hash || compareStrings(a.key, b.key))
    .flatMap((slot) => Array<GreetingPick>(slot.weight).fill(slot.pick))
  const walk = new Array<GreetingPick>(copies.length)
  let position = 0
  for (const copy of copies) {
    walk[position] = copy
    position += 2
    if (position >= copies.length && position % 2 === 0) position = 1
  }
  return walk
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** FNV-1a with a final mix, so that near-identical keys spread out. */
function hashString(value: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193)
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  return (hash ^ (hash >>> 16)) >>> 0
}
