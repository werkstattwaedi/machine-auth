// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  BUILT_IN_FIRST_BADGE,
  matchesGreetingWhen,
  pickGreeting,
  type GreetingRuleWithId,
} from "@oww/shared"
import {
  PREVIEW_PRESETS,
  presetInput,
  previewContext,
  previewGreeting,
  previewSituation,
  withSituation,
  workshopInstant,
  type PreviewInput,
} from "./greeting-preview"

const NOW = new Date("2026-12-22T10:00:00Z")
const input = (over: Partial<PreviewInput> = {}) => ({ ...presetInput(0, NOW), ...over })

function rule(id: string, over: Partial<GreetingRuleWithId> = {}): GreetingRuleWithId {
  return {
    id,
    name: id,
    when: {},
    rank: 7,
    layout: "standard",
    illustration: null,
    texts: [{ title: `${id} {name}`, line: "{n}" }],
    active: true,
    ...over,
  }
}
const show = (i: PreviewInput, rules: GreetingRuleWithId[], illustrations = new Map()) =>
  previewGreeting(i, { name: "Lena", now: NOW }, { rules, illustrations, howto: "howto" })

describe("workshopInstant", () => {
  it("is Zurich time in winter and in summer, wherever the admin sits", () => {
    expect(workshopInstant("2026-12-22", "14:30").toISOString()).toBe("2026-12-22T13:30:00.000Z")
    expect(workshopInstant("2027-07-14", "19:00").toISOString()).toBe("2027-07-14T17:00:00.000Z")
    // The night the clocks go forward: before and after the gap.
    expect(workshopInstant("2027-03-28", "01:00").toISOString()).toBe("2027-03-28T00:00:00.000Z")
    expect(workshopInstant("2027-03-28", "04:00").toISOString()).toBe("2027-03-28T02:00:00.000Z")
  })
})

describe("previewContext", () => {
  it("counts today as a day", () => {
    expect(previewContext(input({ days: "9" }), NOW).dayNumber).toBe(10)
    expect(previewContext(input({ days: "" }), NOW).dayNumber).toBe(1)
    expect(previewContext(input({ days: "-3" }), NOW).dayNumber).toBe(1)
  })

  it("survives emptied date and time fields", () => {
    const ctx = previewContext(input({ date: "", time: "" }), NOW)
    expect(ctx.now.toISOString()).toBe("2026-12-22T11:00:00.000Z")
  })

  it("takes a date or number it can't read for an empty field", () => {
    for (const date of ["12027-03-21", "275760-09-13", "2027-13-01"]) {
      expect(previewContext(input({ date }), NOW).now).toEqual(
        previewContext(input({ date: "" }), NOW).now,
      )
      expect(show(input({ date }), []).greeting.title).toBeTruthy()
    }
    expect(previewContext(input({ days: "1e999" }), NOW).dayNumber).toBeLessThan(Infinity)
  })

  it("belongs to the evening before until 03:00, like at the kiosk", () => {
    const ctx = previewContext(input({ date: "2027-03-22", time: "01:00" }), NOW)
    expect(matchesGreetingWhen({ date: { kind: "day", day: "03-21" } }, ctx)).toBe(true)
  })

  it("knows a workshop only from three days on", () => {
    expect(previewContext(input({ days: "2" }), NOW).topWorkshop).toBeNull()
    expect(previewContext(input({ days: "3" }), NOW).topWorkshop).toBe("holz")
  })

  it("tells first and new badge apart by the days, like the kiosk", () => {
    expect(previewSituation(input({ situation: "firstBadge", days: "4" }))).toBe("newBadge")
    expect(previewSituation(input({ situation: "newBadge", days: "0" }))).toBe("firstBadge")
    expect(previewSituation(input({ situation: "membership", days: "0" }))).toBe("membership")
    for (const situation of ["firstBadge", "newBadge", "membership", null] as const) {
      expect(previewSituation(withSituation(input({ days: "0" }), situation))).toBe(situation)
      expect(previewSituation(withSituation(input({ days: "7" }), situation))).toBe(situation)
    }
  })
})

describe("previewGreeting", () => {
  it("shows what pickGreeting picks and lists it before its equals", () => {
    const rules = ["a", "b", "c", "d"].map((id) => rule(id))
    rules.push(rule("rain", { rank: 6, when: { weather: "rain" } }))
    for (let days = 0; days < 8; days++) {
      const i = input({ days: String(days) })
      const { greeting, winner, matching } = show(i, rules)
      const pick = pickGreeting(previewContext(i, NOW), rules)!
      expect(winner?.id).toBe(pick.rule.id)
      expect(matching[0].id).toBe(pick.rule.id)
      expect(matching.map((r) => r.id).sort()).toEqual(["a", "b", "c", "d"])
      expect(greeting.title).toBe(`${pick.rule.id} Lena`)
      expect(greeting.line).toBe(String(days + 1))
    }
    const wet = show(input({ weather: "rain" }), rules)
    expect(wet.winner?.id).toBe("rain")
    expect(wet.matching).toHaveLength(5)
  })

  it("falls back to the built-in greetings", () => {
    const first = show(input({ days: "0", situation: "firstBadge" }), [])
    expect(first.winner).toBeNull()
    expect(first.greeting.layout).toBe("steps")
    expect(first.greeting.tiles).toHaveLength(BUILT_IN_FIRST_BADGE.tiles!.length)
    expect(show(input(), []).greeting.layout).toBe("standard")
  })

  it("has the countdown and the newcomers' line of the kiosk", () => {
    const of = (over: Partial<PreviewInput>) => {
      const { howto, countdownSeconds } = show(input(over), []).greeting
      return { howto, countdownSeconds }
    }
    expect(of({ days: "4" })).toEqual({ howto: "howto", countdownSeconds: 8 })
    expect(of({ days: "5" })).toEqual({ howto: null, countdownSeconds: 5 })
    expect(of({ days: "0", situation: "firstBadge" })).toEqual({
      howto: null,
      countdownSeconds: null,
    })
  })

  it("prints the day's number on the picture", () => {
    const svg = "<svg><text>{n}</text></svg>"
    const pictures = new Map([["cup", { name: "", svg, tint: "#ffffff" }]])
    const { greeting } = show(input({ days: "9" }), [rule("a", { illustration: "cup" })], pictures)
    expect(greeting.illustrationSvg).toBe("<svg><text>10</text></svg>")
    expect(greeting.tint).toBe("#ffffff")
  })

  it("has presets that mean what they say", () => {
    PREVIEW_PRESETS.forEach((_, i) => {
      const ctx = previewContext(presetInput(i, NOW), NOW)
      expect(Number.isNaN(ctx.now.getTime())).toBe(false)
    })
  })
})
