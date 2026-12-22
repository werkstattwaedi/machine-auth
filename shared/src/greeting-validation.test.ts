// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  greetingSettingsOrDefault,
  validateGreetingIllustrationMeta,
  validateGreetingRule,
  validateGreetingSettings,
} from "./greeting-validation"
import { isKnownGreetingRule } from "./greeting-rules"
import {
  BUILT_IN_FIRST_BADGE,
  BUILT_IN_GREETING,
  DEFAULT_GREETING_SETTINGS,
  type GreetingRule,
} from "./greetings"

const RULE: GreetingRule = {
  name: "Samstag",
  when: { weekday: [6], hour: { from: 9, to: 11 } },
  rank: 7,
  layout: "standard",
  illustration: "default",
  texts: [{ title: "Sali {name}!", line: "Samschtig isch Werkstatt-Tag." }],
  active: true,
}

const STEPS = { ...RULE, layout: "steps", texts: [BUILT_IN_FIRST_BADGE] }

/** The paths of everything wrong with `input`. */
function paths(input: unknown): string[] {
  const result = validateGreetingRule(input)
  return result.ok ? [] : result.problems.map((p) => p.path)
}

const text = (over: object) => ({ ...RULE, texts: [{ ...RULE.texts[0], ...over }] })

describe("validateGreetingRule", () => {
  it("returns a valid rule unchanged, and one the kiosk knows", () => {
    for (const rule of [RULE, STEPS, { ...RULE, weight: 2, texts: [BUILT_IN_GREETING] }]) {
      expect(validateGreetingRule(rule)).toEqual({ ok: true, value: rule })
      expect(isKnownGreetingRule(rule)).toBe(true)
    }
  })

  it("cleans up whitespace and lists", () => {
    const result = validateGreetingRule({
      ...text({ line: " Hüt\n flüged  Spän. " }),
      when: { weekday: [6, 1, 6] },
    })
    expect(result).toMatchObject({
      ok: true,
      value: { when: { weekday: [1, 6] }, texts: [{ line: "Hüt flüged Spän." }] },
    })
  })

  it("counts the title without placeholders, per layout", () => {
    expect(paths(text({ title: "x".repeat(22) + "{name}{n}" }))).toEqual([])
    expect(paths(text({ title: "x".repeat(23) }))).toEqual(["texts.0.title"])
    const steps = (length: number) => ({
      ...STEPS,
      texts: [{ ...BUILT_IN_FIRST_BADGE, title: "x".repeat(length) }],
    })
    expect(paths(steps(28))).toEqual([])
    expect(paths(steps(29))).toEqual(["texts.0.title"])
  })

  const steps = (heading: string, tileText: string) => ({
    ...STEPS,
    texts: [
      {
        ...BUILT_IN_FIRST_BADGE,
        tiles: [{ heading, text: tileText }, ...BUILT_IN_FIRST_BADGE.tiles!.slice(1)],
      },
    ],
  })

  it("keeps the tiles to what their cards have room for, a long name included", () => {
    expect(paths(steps("x".repeat(16), "x".repeat(82)))).toEqual([])
    expect(paths(steps("x".repeat(17), "x".repeat(83)))).toEqual([
      "texts.0.tiles.0.heading",
      "texts.0.tiles.0.text",
    ])
    expect(paths(steps("x", "x".repeat(57) + "{name}"))).toEqual([])
    expect(paths(steps("{name}", "x".repeat(58) + "{name}"))).toEqual([
      "texts.0.tiles.0.heading",
      "texts.0.tiles.0.text",
    ])
  })

  it("names the limit that a long list of days breaks", () => {
    const messageFor = (dayNumber: number[]) => {
      const result = validateGreetingRule({ ...RULE, when: { dayNumber } })
      return result.ok ? null : result.problems[0].message
    }
    const days = Array.from({ length: 51 }, (_, i) => i + 1)
    expect(messageFor(days.slice(1))).toBeNull()
    expect(messageFor(days)).not.toBe(messageFor([0]))
  })

  it.each<[string, unknown, string[]]>([
    ["nothing", null, [""]],
    ["unknown field", { ...RULE, id: "x" }, ["id"]],
    ["empty name", { ...RULE, name: "  " }, ["name"]],
    ["unknown condition", { ...RULE, when: { moon: 1 } }, ["when.moon"]],
    ["prototype key as a condition", { ...RULE, when: { toString: 1 } }, ["when.toString"]],
    ["empty list", { ...RULE, when: { weekday: [] } }, ["when.weekday"]],
    ["hour the wrong way round", { ...RULE, when: { hour: { from: 11, to: 9 } } }, ["when.hour"]],
    ["half hour", { ...RULE, when: { hour: { from: 9.5, to: 11 } } }, ["when.hour"]],
    ["day zero", { ...RULE, when: { dayNumber: [0] } }, ["when.dayNumber"]],
    ["30 February", { ...RULE, when: { date: { kind: "day", day: "02-30" } } }, ["when.date"]],
    ["unknown workshop", { ...RULE, when: { topWorkshop: "küche" } }, ["when.topWorkshop"]],
    ["rank 8", { ...RULE, rank: 8 }, ["rank"]],
    ["weight 0", { ...RULE, weight: 0 }, ["weight"]],
    ["unknown layout", { ...RULE, layout: "hologram" }, ["layout"]],
    ["picture with a path", { ...RULE, illustration: "a/b" }, ["illustration"]],
    ["no active", { ...RULE, active: undefined }, ["active"]],
    ["no texts", { ...RULE, texts: [] }, ["texts"]],
    ["too many texts", { ...RULE, texts: Array(21).fill(RULE.texts[0]) }, ["texts"]],
    ["no title", text({ title: "" }), ["texts.0.title"]],
    ["no line", text({ line: undefined }), ["texts.0.line"]],
    ["unknown placeholder", text({ line: "Hoi {surname}" }), ["texts.0.line"]],
    ["unclosed placeholder", text({ title: "Hoi {name" }), ["texts.0.title"]],
    ["placeholder without its start", text({ title: "Hoi Vorname}!" }), ["texts.0.title"]],
    ["the name twice", text({ title: "{name} {name}" }), ["texts.0.title"]],
    ["the number twice", text({ line: "{n} {n}" }), ["texts.0.line"]],
    ["line too long", text({ line: "x".repeat(121) }), ["texts.0.line"]],
    ["tiles outside of steps", text({ tiles: BUILT_IN_FIRST_BADGE.tiles }), ["texts.0.tiles"]],
    ["steps without tiles", { ...RULE, layout: "steps" }, ["texts.0.tiles"]],
    [
      "two tiles",
      {
        ...STEPS,
        texts: [{ ...BUILT_IN_FIRST_BADGE, tiles: BUILT_IN_FIRST_BADGE.tiles!.slice(1) }],
      },
      ["texts.0.tiles"],
    ],
  ])("refuses: %s", (_name, input, expected) => {
    expect(paths(input)).toEqual(expected)
  })

  it("accepts 29 February", () => {
    expect(paths({ ...RULE, when: { date: { kind: "day", day: "02-29" } } })).toEqual([])
  })
})

describe("greeting settings", () => {
  it("accepts the defaults", () => {
    expect(validateGreetingSettings(DEFAULT_GREETING_SETTINGS)).toEqual({
      ok: true,
      value: DEFAULT_GREETING_SETTINGS,
    })
  })

  it.each([
    [{ howto: "" }, "howto"],
    [{ howto: "Hoi {name}" }, "howto"],
    [{ howto: "Hoi name}" }, "howto"],
    [{ station: "WAE" }, "station"],
    [{ weather: { ...DEFAULT_GREETING_SETTINGS.weather, rainMm: 0 } }, "weather.rainMm"],
    [{ weather: { ...DEFAULT_GREETING_SETTINGS.weather, heatC: NaN } }, "weather.heatC"],
    [{ weather: { ...DEFAULT_GREETING_SETTINGS.weather, frostC: "-3" } }, "weather.frostC"],
  ])("refuses %j", (over, path) => {
    const result = validateGreetingSettings({ ...DEFAULT_GREETING_SETTINGS, ...over })
    expect(result.ok ? [] : result.problems.map((p) => p.path)).toEqual([path])
  })

  it("reads stored settings with defaults for what is missing or broken", () => {
    expect(greetingSettingsOrDefault(undefined)).toEqual(DEFAULT_GREETING_SETTINGS)
    expect(greetingSettingsOrDefault({ howto: "So!", weather: { heatC: 28, rainMm: "x" } })).toEqual({
      howto: "So!",
      weather: { ...DEFAULT_GREETING_SETTINGS.weather, heatC: 28 },
    })
  })
})

describe("validateGreetingIllustrationMeta", () => {
  it("normalises the tint and refuses anything but #rrggbb", () => {
    expect(validateGreetingIllustrationMeta({ name: "Holz", tint: "#F6EDD8" })).toEqual({
      ok: true,
      value: { name: "Holz", tint: "#f6edd8" },
    })
    for (const tint of ["red", "#fff", "#f6edd8;", null]) {
      expect(validateGreetingIllustrationMeta({ name: "Holz", tint }).ok).toBe(false)
    }
  })
})
