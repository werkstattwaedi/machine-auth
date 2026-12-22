// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A greeting rule while it is being edited (#872): between the stored doc and
 * the form. Admins see the placeholders as {Vorname} and {Anzahl}; stored are
 * {name} and {n}. Everything in a draft is in the admins' wording.
 *
 * A stored rule may come from a newer build (ADM-24). A draft therefore keeps
 * what this build doesn't know, so the check refuses to save it, instead of
 * dropping it and saving something that applies to other people.
 */

import {
  GREETING_LAYOUTS,
  GREETING_RANKS,
  describeGreetingWhen,
  fillGreeting,
  greetingConditionProblem,
  isKnownGreetingRule,
  unknownGreetingPlaceholder,
  validateGreetingRule,
  type GreetingDate,
  type GreetingLayoutId,
  type GreetingProblem,
  type GreetingRule,
  type GreetingText,
  type GreetingTile,
  type GreetingWhen,
} from "@oww/shared"

export const SHOWN_NAME = "{Vorname}"
export const SHOWN_NUMBER = "{Anzahl}"

export interface RuleDraft {
  name: string
  /** Not `GreetingWhen`: may hold conditions this build doesn't know. */
  when: Record<string, unknown>
  rank: number
  weight?: number
  /** Not `GreetingLayoutId`, for the same reason. */
  layout: string
  illustration: string | null
  texts: GreetingText[]
  active: boolean
}

export function showPlaceholders(stored: string): string {
  return stored.replaceAll("{name}", SHOWN_NAME).replaceAll("{n}", SHOWN_NUMBER)
}

export function storePlaceholders(shown: string): string {
  return shown.replaceAll(SHOWN_NAME, "{name}").replaceAll(SHOWN_NUMBER, "{n}")
}

function mapText(text: GreetingText, map: (value: string) => string): GreetingText {
  return {
    ...text,
    title: map(text.title),
    line: map(text.line),
    ...(text.tiles
      ? {
          tiles: text.tiles.map((tile) => ({
            ...tile,
            heading: map(tile.heading),
            text: map(tile.text),
          })),
        }
      : {}),
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isTextShaped(value: unknown): value is GreetingText {
  return (
    isObject(value) &&
    typeof value.title === "string" &&
    typeof value.line === "string" &&
    (value.tiles === undefined ||
      (Array.isArray(value.tiles) &&
        value.tiles.every(
          (tile) =>
            isObject(tile) && typeof tile.heading === "string" && typeof tile.text === "string",
        )))
  )
}

/** The stored doc as a draft, or null when the form has no fields for it. */
export function ruleToDraft(stored: object): RuleDraft | null {
  const rule: Record<string, unknown> = { ...stored }
  // Not part of the rule: added by the collection hook and the server.
  delete rule.id
  delete rule.modifiedBy
  delete rule.modifiedAt
  if (typeof rule.name !== "string" || !isObject(rule.when)) return null
  if (!Array.isArray(rule.texts) || !rule.texts.every(isTextShaped)) return null
  return {
    ...(rule as unknown as RuleDraft),
    texts: rule.texts.map((text) => mapText(text, showPlaceholders)),
  }
}

/** What goes to the server; only valid when `draftProblems` finds nothing. */
export function draftToRule(draft: RuleDraft): GreetingRule {
  const layout = isLayout(draft.layout) ? GREETING_LAYOUTS[draft.layout] : null
  return {
    ...draft,
    texts: draft.texts.map((text) => {
      const stored = mapText(text, storePlaceholders)
      // Kept in the draft, so that trying another layout doesn't lose them.
      if (layout && !layout.tiles) delete stored.tiles
      return stored
    }),
  } as GreetingRule
}

export function isLayout(layout: string): layout is GreetingLayoutId {
  return Object.hasOwn(GREETING_LAYOUTS, layout)
}

/** Everything that keeps the draft from being saved, worded for the admin. */
export function draftProblems(
  draft: RuleDraft,
  illustrationIds: { has(id: string): boolean },
): GreetingProblem[] {
  const checked = validateGreetingRule(draftToRule(draft))
  const problems = checked.ok
    ? []
    : checked.problems.map((p) => ({ ...p, message: showPlaceholders(p.message) }))
  // {name} is what we store, not what the admin was offered; typed here it
  // would pass the check above and turn into {Vorname} behind their back.
  draft.texts.forEach((text, i) => {
    const fields: [string, string][] = [
      ["title", text.title],
      ["line", text.line],
      ...(draft.layout === "steps" ? (text.tiles ?? []) : []).flatMap(
        (tile, j): [string, string][] => [
          [`tiles.${j}.heading`, tile.heading],
          [`tiles.${j}.text`, tile.text],
        ],
      ),
    ]
    for (const [field, value] of fields) {
      const typed = value.match(/\{(?:name|n)\}/)
      if (typed) {
        problems.push({
          path: `texts.${i}.${field}`,
          message: `Platzhalter ${typed[0]} gibt es nicht`,
        })
      }
    }
  })
  if (draft.illustration !== null && !illustrationIds.has(draft.illustration)) {
    problems.push({ path: "illustration", message: "Das gewählte Bild gibt es nicht mehr" })
  }
  return problems
}

/** Why the kiosk never shows this stored rule (ADM-24), or null. */
export function unknownRuleReason(rule: object): string | null {
  if (isKnownGreetingRule(rule)) return null
  const { when, layout, texts } = rule as Partial<Record<keyof GreetingRule, unknown>>
  const reasons: string[] = []
  if (isObject(when)) {
    for (const key of Object.keys(when)) {
      const problem = greetingConditionProblem(key, when[key])
      if (problem) reasons.push(problem)
    }
  }
  if (typeof layout !== "string" || !isLayout(layout)) {
    reasons.push(`Das Layout «${String(layout)}» gibt es nicht`)
  }
  if (Array.isArray(texts)) {
    for (const text of texts.filter(isTextShaped)) {
      const unknown =
        unknownGreetingPlaceholder(text.title) ?? unknownGreetingPlaceholder(text.line)
      if (unknown) reasons.push(`Den Platzhalter ${unknown} gibt es nicht`)
    }
  }
  if (reasons.length === 0) reasons.push("Die Angaben sind unvollständig")
  return `Erscheint nicht am Kiosk. ${[...new Set(reasons)].join(". ")}.`
}

export function newRuleDraft(): RuleDraft {
  return {
    name: "",
    when: {},
    rank: 7,
    layout: "standard",
    illustration: null,
    texts: [emptyText()],
    active: true,
  }
}

export function emptyText(): GreetingText {
  return { title: `Hoi ${SHOWN_NAME}!`, line: "" }
}

const EMPTY_TILE: GreetingTile = { heading: "", text: "" }

/** Always three, whatever the draft holds so far. */
export function tilesOf(text: GreetingText): GreetingTile[] {
  return [0, 1, 2].map((i) => text.tiles?.[i] ?? EMPTY_TILE)
}

export function withLayout(draft: RuleDraft, layout: GreetingLayoutId): RuleDraft {
  return {
    ...draft,
    layout,
    texts: GREETING_LAYOUTS[layout].tiles
      ? draft.texts.map((text) => ({ ...text, tiles: tilesOf(text) }))
      : draft.texts,
  }
}

// ── conditions ───────────────────────────────────────────────────────────

/** What a condition starts with when it is added. */
export const CONDITION_DEFAULTS: { [K in keyof GreetingWhen]-?: NonNullable<GreetingWhen[K]> } = {
  situation: "newBadge",
  dayNumber: [10],
  date: { kind: "day", day: "06-01" },
  weekday: [6],
  hour: { from: 9, to: 12 },
  weather: "rain",
  topWorkshop: "holz",
}

/**
 * Whether the builder has controls for the value. Wider than valid: a list
 * may be empty and the hours reversed while someone is still choosing.
 */
export function isEditableCondition(key: string, value: unknown): boolean {
  if (greetingConditionProblem(key, value) === null) return true
  if (key === "weekday") {
    return Array.isArray(value) && value.every((v) => Number.isInteger(v) && v >= 1 && v <= 7)
  }
  if (key === "dayNumber") {
    return Array.isArray(value) && value.every((v) => typeof v === "number")
  }
  if (key === "hour") {
    return (
      isObject(value) &&
      greetingConditionProblem("hour", { from: value.from, to: 24 }) === null &&
      greetingConditionProblem("hour", { from: 0, to: value.to }) === null
    )
  }
  return false
}

/**
 * The numbers as typed, NaN for what is none: it stays in the draft, so that
 * the rule check refuses it instead of "10.5" quietly becoming 10 and 5.
 */
export function parseDayNumbers(input: string): number[] {
  const entries = input.replace(/(\d)['’](?=\d)/g, "$1").split(/[\s,;]+/).filter(Boolean)
  return [...new Set(entries.map((entry) => (/^\d+$/.test(entry) ? Number(entry) : NaN)))]
}

export function toggleWeekday(weekdays: number[], day: number): number[] {
  return weekdays.includes(day)
    ? weekdays.filter((d) => d !== day)
    : [...weekdays, day].sort((a, b) => a - b)
}

/** Switch the kind of a date, keeping as much of it as the new kind has. */
export function withDateKind(date: GreetingDate, kind: GreetingDate["kind"]): GreetingDate {
  const from =
    date.kind === "day"
      ? date.day
      : date.kind === "range"
        ? date.from
        : `${String(date.month).padStart(2, "0")}-01`
  switch (kind) {
    case "day":
      return { kind, day: from }
    case "range":
      return { kind, from, to: from }
    case "nthWeekday":
      return { kind, nth: 1, weekday: 6, month: Number(from.slice(0, 2)) }
  }
}

/** February has 29: the 29th is a day an admin may mean. */
export function daysInMonth(month: number): number {
  return new Date(Date.UTC(2024, month, 0)).getUTCDate()
}

/** "MM-DD" with one part changed; the day follows into a shorter month. */
export function withMonthDay(
  monthDay: string,
  change: { month?: number; day?: number },
): string {
  const month = change.month ?? Number(monthDay.slice(0, 2))
  const day = Math.min(change.day ?? Number(monthDay.slice(3)), daysInMonth(month))
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

// ── list ─────────────────────────────────────────────────────────────────

export type RuleFilter = "all" | "person" | "worldDay" | "weather" | "time" | "workshop" | "off"

/** The little the list needs of a rule; anything may be missing in a stored one. */
type ListedRule = Pick<GreetingRule, "name" | "when" | "rank" | "texts" | "active">

function hasWorkshop(rule: ListedRule): boolean {
  return isObject(rule.when) && rule.when.topWorkshop !== undefined
}

export const RULE_FILTERS: {
  value: RuleFilter
  label: string
  matches: (rule: ListedRule) => boolean
}[] = [
  { value: "all", label: "Alle", matches: () => true },
  { value: "person", label: "Person", matches: (r) => r.rank <= 4 },
  { value: "worldDay", label: "Welttage", matches: (r) => r.rank === 5 },
  { value: "weather", label: "Wetter", matches: (r) => r.rank === 6 },
  {
    value: "time",
    label: "Zeit und Saison",
    matches: (r) => r.rank === 7 && !hasWorkshop(r),
  },
  { value: "workshop", label: "Werkstatt", matches: hasWorkshop },
  { value: "off", label: "Ausgeschaltet", matches: (r) => !r.active },
]

/** The rule's condition for the list, or null where its name says it already. */
export function listedCondition(rule: Pick<ListedRule, "name" | "when">): string | null {
  const condition = describeGreetingWhen(rule.when)
  return condition.toLowerCase() === String(rule.name).trim().toLowerCase() ? null : condition
}

/** The texts a list row can print. */
export function printableTexts(rule: { texts: unknown }): GreetingText[] {
  return Array.isArray(rule.texts) ? rule.texts.filter(isTextShaped) : []
}

export function matchesSearch(rule: ListedRule, search: string): boolean {
  const row = [
    rule.name,
    describeGreetingWhen(rule.when),
    ...printableTexts(rule).map((t) => showPlaceholders(`${t.title} ${t.line}`)),
  ]
    .join("\n")
    .toLowerCase()
  return search
    .toLowerCase()
    .split(/\s+/)
    .every((word) => row.includes(word))
}

export interface RankGroup<T> {
  rank: number
  label: string
  rules: T[]
}

/** For sorting; a malformed stored doc may lack its name. */
export function byName(a: { name: string }, b: { name: string }): number {
  return String(a.name ?? "").localeCompare(String(b.name ?? ""), "de-CH", { numeric: true })
}

/** By rank, then by name; a rank this build doesn't know still gets a group. */
export function groupByRank<T extends ListedRule>(rules: readonly T[]): RankGroup<T>[] {
  const byRank = new Map<number, T[]>()
  for (const rule of rules) {
    byRank.set(rule.rank, [...(byRank.get(rule.rank) ?? []), rule])
  }
  return [...byRank]
    .sort(([a], [b]) => a - b)
    .map(([rank, group]) => ({
      rank,
      label: GREETING_RANKS[rank] ?? `Vorrang ${rank}`,
      rules: group.sort(byName),
    }))
}

// ── samples ──────────────────────────────────────────────────────────────

export const SAMPLE_NAME = "Lena"
/** 25 characters, the length a title has to survive. */
export const LONG_SAMPLE_NAME = "Maximilian-Alexander-Luca"

/** The day number to show a rule with: its own first one, else any. */
export function sampleNumber(rule: { when: unknown }): number {
  const days = isObject(rule.when) ? rule.when.dayNumber : undefined
  return Array.isArray(days) && Number.isInteger(days[0]) ? days[0] : 12
}

/** Fill a text in the admins' wording. */
export function fillShown(text: string, values: { name: string; n: number }): string {
  return fillGreeting(storePlaceholders(text), values)
}
