// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What an admin may save as a greeting rule, picture or setting (#872,
 * ADM-23). The editor flags with it and the callables refuse with it, so the
 * messages are German and written for the person editing.
 */

import {
  GREETING_CONDITION_LABELS,
  MAX_GREETING_RANK,
  MAX_GREETING_WEIGHT,
  greetingConditionProblem,
  unknownGreetingPlaceholder,
} from "./greeting-rules"
import { hasOwn, isIntegerIn, isPlainObject } from "./greeting-util"
import {
  DEFAULT_GREETING_SETTINGS,
  GREETING_LAYOUTS,
  type GreetingLayoutId,
  type GreetingRule,
  type GreetingSettings,
  type GreetingText,
  type GreetingTile,
  type GreetingWhen,
} from "./greetings"

export interface GreetingProblem {
  /** Where, e.g. "name", "when.hour", "texts.0.title", "weather.heatC". */
  path: string
  message: string
}

export type GreetingValidation<T> =
  | { ok: true; value: T }
  | { ok: false; problems: GreetingProblem[] }

export const GREETING_LIMITS = {
  name: 80,
  line: 120,
  texts: 20,
  /**
   * What the card has room for at 1280x720 (one line, four lines), measured
   * with German text: beyond this the kiosk cuts it off.
   */
  tileHeading: 16,
  tileText: 82,
  howto: 240,
  illustrationName: 60,
} as const

const TILES = 3

/**
 * What {name} counts for in a tile, which can't shrink its text like the
 * title does: a double first name still has to fit.
 */
const NAME_LENGTH_IN_TILE = 25

/** Ranges outside of which a threshold is a typo (0 mm would be "always"). */
const THRESHOLDS: Record<
  keyof GreetingSettings["weather"],
  { label: string; min: number; max: number }
> = {
  rainMm: { label: "Regen ab", min: 0.1, max: 50 },
  snowMaxC: { label: "Schnee bis", min: -20, max: 10 },
  heatC: { label: "Hitze ab", min: 15, max: 45 },
  frostC: { label: "Frost bis", min: -40, max: 5 },
}

/** Characters as a person counts them, not UTF-16 units. */
function lengthOf(text: string): number {
  return Array.from(text).length
}

/** Characters of a title that count against its layout's budget. */
export function greetingTitleLength(title: string): number {
  return lengthOf(title.replace(/\{(?:name|n)\}/g, ""))
}

/** Doc ids: the seed's slugs and Firestore's own ids, nothing with a path in it. */
export function isGreetingDocId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)
}

/** One visible line: control characters and line breaks become spaces. */
function cleanText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim()
}

class Problems {
  readonly list: GreetingProblem[] = []

  add(path: string, message: string): void {
    this.list.push({ path, message })
  }

  unknownKeys(value: Record<string, unknown>, known: string[], prefix = ""): void {
    for (const key of Object.keys(value)) {
      if (!known.includes(key)) this.add(prefix + key, `Unbekanntes Feld «${key}»`)
    }
  }

  text(
    value: unknown,
    path: string,
    label: string,
    options: {
      max: number
      required?: boolean
      placeholders?: boolean
      /** Characters `{name}` counts for; else as written. */
      nameLength?: number
    }
  ): string {
    if (typeof value !== "string") {
      this.add(path, `${label} fehlt`)
      return ""
    }
    const text = cleanText(value)
    if (options.required !== false && text === "") this.add(path, `${label} fehlt`)
    const { nameLength } = options
    const counted =
      nameLength === undefined ? text : text.replace(/\{name\}/g, "x".repeat(nameLength))
    if (lengthOf(counted) > options.max) {
      const name = counted === text ? "" : `, {name} zählt als ${nameLength}`
      this.add(path, `${label} ist zu lang (höchstens ${options.max} Zeichen${name})`)
    }
    if (options.placeholders) this.placeholders(text, path)
    return text
  }

  placeholders(text: string, path: string): void {
    const unknown = unknownGreetingPlaceholder(text)
    if (unknown) {
      this.add(path, `Platzhalter ${unknown} gibt es nicht`)
      return
    }
    // Checked here only: a stored text like this can still be shown.
    if (text.replace(/\{[^}]*\}/g, "").includes("}")) {
      this.add(path, "Vor «}» fehlt eine «{»")
      return
    }
    // Repeated, they would get around the title's budget, which leaves them out.
    const twice = ["{name}", "{n}"].find((part) => text.split(part).length > 2)
    if (twice) this.add(path, `${twice} ist nur einmal möglich`)
  }
}

function result<T>(problems: Problems, value: T): GreetingValidation<T> {
  return problems.list.length > 0
    ? { ok: false, problems: problems.list }
    : { ok: true, value }
}

const NOT_AN_OBJECT: GreetingValidation<never> = {
  ok: false,
  problems: [{ path: "", message: "Ungültige Daten" }],
}

/**
 * Check a rule as it would be saved: the stored fields only, no `id` or
 * `modifiedBy`. The returned value is cleaned up (trimmed, lists sorted).
 */
export function validateGreetingRule(input: unknown): GreetingValidation<GreetingRule> {
  if (!isPlainObject(input)) return NOT_AN_OBJECT
  const problems = new Problems()
  problems.unknownKeys(input, [
    "name",
    "when",
    "rank",
    "weight",
    "layout",
    "illustration",
    "texts",
    "active",
  ])

  const name = problems.text(input.name, "name", "Name", { max: GREETING_LIMITS.name })
  const when = validateWhen(input.when, problems)
  if (!isIntegerIn(input.rank, 1, MAX_GREETING_RANK)) {
    problems.add("rank", `Vorrang muss zwischen 1 und ${MAX_GREETING_RANK} liegen`)
  }
  if (input.weight !== undefined && !isIntegerIn(input.weight, 1, MAX_GREETING_WEIGHT)) {
    problems.add("weight", `Häufigkeit muss zwischen 1 und ${MAX_GREETING_WEIGHT} liegen`)
  }
  if (input.illustration !== null && !isGreetingDocId(input.illustration)) {
    problems.add("illustration", "Dieses Bild gibt es nicht")
  }
  if (typeof input.active !== "boolean") {
    problems.add("active", "Angabe fehlt, ob der Gruss aktiv ist")
  }
  let texts: GreetingText[] = []
  if (typeof input.layout !== "string" || !hasOwn(GREETING_LAYOUTS, input.layout)) {
    problems.add("layout", "Dieses Layout gibt es nicht")
  } else {
    texts = validateTexts(input.texts, input.layout as GreetingLayoutId, problems)
  }

  return result(problems, {
    name,
    when,
    rank: input.rank as number,
    // Firestore refuses `undefined`, so the default stays absent.
    ...(input.weight === undefined ? {} : { weight: input.weight as number }),
    layout: input.layout as GreetingLayoutId,
    illustration: input.illustration as string | null,
    texts,
    active: input.active as boolean,
  })
}

function validateWhen(input: unknown, problems: Problems): GreetingWhen {
  if (!isPlainObject(input)) {
    problems.add("when", "Bedingungen fehlen")
    return {}
  }
  for (const key of Object.keys(input)) {
    const problem = greetingConditionProblem(key, input[key])
    if (problem) problems.add(`when.${key}`, problem)
  }
  // Rebuilt from the known keys, so the callable stores nothing else.
  const when: Record<string, unknown> = {}
  for (const key of Object.keys(GREETING_CONDITION_LABELS)) {
    if (!hasOwn(input, key)) continue
    const value = input[key]
    when[key] = Array.isArray(value)
      ? [...new Set(value as number[])].sort((a, b) => a - b)
      : value
  }
  return when as GreetingWhen
}

function validateTexts(
  input: unknown,
  layout: GreetingLayoutId,
  problems: Problems
): GreetingText[] {
  if (!Array.isArray(input) || input.length === 0) {
    problems.add("texts", "Mindestens ein Text ist nötig")
    return []
  }
  if (input.length > GREETING_LIMITS.texts) {
    problems.add("texts", `Höchstens ${GREETING_LIMITS.texts} Texte pro Gruss`)
    return []
  }
  return input.map((text, i) => validateText(text, `texts.${i}`, layout, problems))
}

function validateText(
  input: unknown,
  path: string,
  layout: GreetingLayoutId,
  problems: Problems
): GreetingText {
  if (!isPlainObject(input)) {
    problems.add(path, "Ungültiger Text")
    return { title: "", line: "" }
  }
  const { titleMax, tiles: needsTiles } = GREETING_LAYOUTS[layout]
  problems.unknownKeys(input, needsTiles ? ["title", "line", "tiles"] : ["title", "line"], `${path}.`)

  const title = typeof input.title === "string" ? cleanText(input.title) : ""
  if (title === "") problems.add(`${path}.title`, "Titel fehlt")
  if (greetingTitleLength(title) > titleMax) {
    problems.add(
      `${path}.title`,
      `Titel ist zu lang (höchstens ${titleMax} Zeichen ohne Platzhalter)`
    )
  }
  problems.placeholders(title, `${path}.title`)
  const line = problems.text(input.line, `${path}.line`, "Zeile", {
    max: GREETING_LIMITS.line,
    required: false,
    placeholders: true,
  })
  if (!needsTiles) return { title, line }
  return { title, line, tiles: validateTiles(input.tiles, `${path}.tiles`, problems) }
}

function validateTiles(input: unknown, path: string, problems: Problems): GreetingTile[] {
  if (!Array.isArray(input) || input.length !== TILES) {
    problems.add(path, `Genau ${TILES} Felder sind nötig`)
    return []
  }
  return input.map((tile, i) => {
    const at = `${path}.${i}`
    if (!isPlainObject(tile)) {
      problems.add(at, `Feld ${i + 1} ist ungültig`)
      return { heading: "", text: "" }
    }
    problems.unknownKeys(tile, ["heading", "text"], `${at}.`)
    return {
      heading: problems.text(tile.heading, `${at}.heading`, `Titel von Feld ${i + 1}`, {
        max: GREETING_LIMITS.tileHeading,
        nameLength: NAME_LENGTH_IN_TILE,
        placeholders: true,
      }),
      text: problems.text(tile.text, `${at}.text`, `Text von Feld ${i + 1}`, {
        max: GREETING_LIMITS.tileText,
        nameLength: NAME_LENGTH_IN_TILE,
        placeholders: true,
      }),
    }
  })
}

export function validateGreetingSettings(input: unknown): GreetingValidation<GreetingSettings> {
  if (!isPlainObject(input)) return NOT_AN_OBJECT
  const problems = new Problems()
  problems.unknownKeys(input, ["howto", "weather"])
  const howto = problems.text(input.howto, "howto", "Anleitung", { max: GREETING_LIMITS.howto })
  // Shown as is, so not even the two known placeholders are filled here.
  if (/[{}]/.test(howto)) {
    problems.add("howto", "Platzhalter sind in der Anleitung nicht möglich")
  }

  const weather = isPlainObject(input.weather) ? input.weather : {}
  problems.unknownKeys(weather, Object.keys(THRESHOLDS), "weather.")
  for (const [key, { label, min, max }] of Object.entries(THRESHOLDS)) {
    if (!isThreshold(weather[key], min, max)) {
      problems.add(`weather.${key}`, `${label}: Zahl zwischen ${min} und ${max} angeben`)
    }
  }
  const { rainMm, snowMaxC, heatC, frostC } =
    weather as unknown as GreetingSettings["weather"]
  return result(problems, { howto, weather: { rainMm, snowMaxC, heatC, frostC } })
}

function isThreshold(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && value >= min && value <= max
}

/** Stored settings with every missing or unusable value at its default. */
export function greetingSettingsOrDefault(stored: unknown): GreetingSettings {
  const defaults = DEFAULT_GREETING_SETTINGS
  const settings = isPlainObject(stored) ? stored : {}
  const weather = isPlainObject(settings.weather) ? settings.weather : {}
  const threshold = (key: keyof GreetingSettings["weather"]): number => {
    const value = weather[key]
    const { min, max } = THRESHOLDS[key]
    return isThreshold(value, min, max) ? value : defaults.weather[key]
  }
  return {
    howto:
      typeof settings.howto === "string" && settings.howto.trim() !== ""
        ? settings.howto
        : defaults.howto,
    weather: {
      rainMm: threshold("rainMm"),
      snowMaxC: threshold("snowMaxC"),
      heatC: threshold("heatC"),
      frostC: threshold("frostC"),
    },
  }
}

/**
 * Name and wall colour of a picture; the SVG itself is checked by the
 * functions (`validateGreetingSvg`), which have an XML parser.
 */
export function validateGreetingIllustrationMeta(input: {
  name: unknown
  tint?: unknown
}): GreetingValidation<{ name: string; tint?: string }> {
  const problems = new Problems()
  const name = problems.text(input.name, "name", "Name", {
    max: GREETING_LIMITS.illustrationName,
  })
  if (input.tint === undefined) return result(problems, { name })
  if (typeof input.tint !== "string" || !/^#[0-9a-f]{6}$/i.test(input.tint)) {
    problems.add("tint", "Farbe als #rrggbb angeben")
  }
  return result(problems, { name, tint: String(input.tint).toLowerCase() })
}
