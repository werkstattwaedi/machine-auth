// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  describeGreetingWhen,
  greetingsCanMeet,
  isKnownGreetingRule,
  matchesGreetingWhen,
  matchingGreetingRules,
  pickGreeting,
  type GreetingContext,
  type GreetingRuleWithId,
} from "./greeting-rules"
import type { GreetingText, GreetingWhen } from "./greetings"

// Monday 21 December 2026, 10:00 in Zurich.
const MONDAY_10 = new Date("2026-12-21T09:00:00Z")

function ctx(over: Partial<GreetingContext> = {}): GreetingContext {
  return { userId: "u1", now: MONDAY_10, dayNumber: 12, weather: [], ...over }
}

const at = (iso: string) => ctx({ now: new Date(iso) })

function texts(count: number): GreetingText[] {
  return Array.from({ length: count }, (_, i) => ({ title: `T${i}`, line: "" }))
}

function rule(id: string, over: Partial<GreetingRuleWithId> = {}): GreetingRuleWithId {
  return {
    id,
    name: id,
    when: {},
    rank: 7,
    layout: "standard",
    illustration: null,
    texts: texts(1),
    active: true,
    ...over,
  }
}

describe("greeting conditions", () => {
  const cases: [string, GreetingWhen, GreetingContext, boolean][] = [
    ["empty always matches", {}, ctx(), true],
    ["situation", { situation: "newBadge" }, ctx({ situation: "newBadge" }), true],
    ["other situation", { situation: "newBadge" }, ctx({ situation: "firstBadge" }), false],
    ["no situation", { situation: "newBadge" }, ctx(), false],
    ["day number in the list", { dayNumber: [10, 12] }, ctx(), true],
    ["day number not in the list", { dayNumber: [10, 25] }, ctx(), false],
    ["weather", { weather: "rain" }, ctx({ weather: ["frost", "rain"] }), true],
    ["no weather", { weather: "rain" }, ctx(), false],
    ["workshop", { topWorkshop: "holz" }, ctx({ topWorkshop: "holz" }), true],
    ["workshop unknown", { topWorkshop: "holz" }, ctx({ topWorkshop: null }), false],
    ["all must match", { weekday: [1], hour: { from: 9, to: 10 } }, ctx(), false],

    // Hours follow the clock on the wall; `to` is exclusive.
    ["hour start", { hour: { from: 10, to: 11 } }, ctx(), true],
    ["hour end", { hour: { from: 9, to: 11 } }, at("2026-12-21T10:00:00Z"), false],
    ["hour just before the end", { hour: { from: 9, to: 11 } }, at("2026-12-21T09:59:59Z"), true],
    ["hour in summer time", { hour: { from: 10, to: 11 } }, at("2026-07-06T08:00:00Z"), true],
    ["hour 24", { hour: { from: 21, to: 24 } }, at("2026-12-21T22:59:00Z"), true],
    ["midnight is hour 0", { hour: { from: 0, to: 1 } }, at("2026-12-21T23:00:00Z"), true],

    // Days are business days: 02:59 still belongs to the day before.
    ["weekday at 02:59", { weekday: [1] }, at("2026-12-22T01:59:00Z"), true],
    ["weekday at 03:00", { weekday: [1] }, at("2026-12-22T02:00:00Z"), false],
    ["Sunday is 7", { weekday: [7] }, at("2026-12-20T12:00:00Z"), true],
    ["day", { date: { kind: "day", day: "12-21" } }, ctx(), true],
    ["day at 02:59", { date: { kind: "day", day: "12-21" } }, at("2026-12-22T01:59:00Z"), true],
    ["next day", { date: { kind: "day", day: "12-22" } }, ctx(), false],
    ["leap day", { date: { kind: "day", day: "02-29" } }, at("2028-02-29T12:00:00Z"), true],
    ["no leap day", { date: { kind: "day", day: "02-29" } }, at("2027-03-01T12:00:00Z"), false],
    ["range start", { date: { kind: "range", from: "12-21", to: "12-24" } }, ctx(), true],
    ["range end", { date: { kind: "range", from: "12-01", to: "12-21" } }, ctx(), true],
    ["after range", { date: { kind: "range", from: "12-01", to: "12-20" } }, ctx(), false],
    ["wrap, December", { date: { kind: "range", from: "12-20", to: "01-06" } }, ctx(), true],
    [
      "wrap, January",
      { date: { kind: "range", from: "12-20", to: "01-06" } },
      at("2027-01-06T12:00:00Z"),
      true,
    ],
    [
      "wrap, outside",
      { date: { kind: "range", from: "12-20", to: "01-06" } },
      at("2027-01-07T12:00:00Z"),
      false,
    ],
    [
      "second Saturday in June",
      { date: { kind: "nthWeekday", nth: 2, weekday: 6, month: 6 } },
      at("2026-06-13T12:00:00Z"),
      true,
    ],
    [
      "first Saturday in June",
      { date: { kind: "nthWeekday", nth: 2, weekday: 6, month: 6 } },
      at("2026-06-06T12:00:00Z"),
      false,
    ],
    [
      "fifth Saturday, which only some months have",
      { date: { kind: "nthWeekday", nth: 5, weekday: 6, month: 10 } },
      at("2026-10-31T12:00:00Z"),
      true,
    ],
  ]
  it.each(cases)("%s", (_name, when, context, expected) => {
    expect(matchesGreetingWhen(when, context)).toBe(expected)
  })

  it.each([
    { courseToday: true },
    { constructor: {} },
    { hour: { min: 9, max: 11 } },
    { hour: [9, 11] },
    { hour: { from: 11, to: 9 } },
    { weekday: [] },
    { weekday: 1 },
    { weekday: null },
    { weekday: undefined },
    { dayNumber: ["12"] },
    { date: "12-21" },
    { date: null },
    { date: { kind: "week", week: 52 } },
    { date: { kind: "day", day: "12-21", year: 2026 } },
    { weather: "toString" },
    null,
    "always",
    [],
  ])("never matches what it doesn't understand: %j", (when) => {
    expect(matchesGreetingWhen(when, ctx())).toBe(false)
  })
})

describe("describeGreetingWhen", () => {
  it.each([
    [{}, "Immer"],
    [{ hour: { from: 9, to: 11 }, weekday: [6] }, "Samstag · 9 bis 11 Uhr"],
    [{ weekday: [5, 1, 3, 2, 4] }, "Montag bis Freitag"],
    [{ weekday: [6, 7] }, "Samstag oder Sonntag"],
    [{ dayNumber: [10, 25, 50] }, "10., 25. oder 50. Tag in der Werkstatt"],
    [{ date: { kind: "day", day: "03-01" } }, "1. März"],
    [{ date: { kind: "range", from: "12-20", to: "01-06" } }, "20. Dezember bis 6. Januar"],
    [{ date: { kind: "nthWeekday", nth: 2, weekday: 6, month: 6 } }, "2. Samstag im Juni"],
    [{ topWorkshop: "holz", weather: "rain" }, "Regen · meistens in Holz"],
    [{ situation: "membership" }, "Mitgliedschaft neu aktiv"],
    [{ weekday: [] }, "Wochentag fehlt"],
    [{ hour: "früh", moon: "full" }, "Uhrzeit ungültig · unbekannte Bedingung «moon»"],
    [null, "Unbekannte Bedingung"],
  ])("%j → %s", (when, sentence) => {
    expect(describeGreetingWhen(when)).toBe(sentence)
  })
})

describe("isKnownGreetingRule", () => {
  it("accepts a stored rule with its audit fields", () => {
    expect(isKnownGreetingRule({ ...rule("a"), modifiedBy: "admin" })).toBe(true)
  })

  it("keeps a title over today's budget", () => {
    expect(isKnownGreetingRule(rule("a", { texts: [{ title: "x".repeat(60), line: "" }] }))).toBe(
      true
    )
  })

  it.each([
    { when: { moon: "full" } },
    { layout: "hologram" },
    { layout: "constructor" },
    { rank: "7" },
    { rank: 0 },
    { weight: 0 },
    { texts: [] },
    { texts: [null] },
    { texts: [{ title: "Hoi {surname}!", line: "" }] },
    { layout: "steps" },
    { illustration: undefined },
    { active: undefined },
  ])("refuses %j", (over) => {
    expect(isKnownGreetingRule({ ...rule("a"), ...over })).toBe(false)
  })

  it("never throws", () => {
    for (const value of [null, undefined, 1, "x", [], {}]) {
      expect(isKnownGreetingRule(value)).toBe(false)
    }
  })
})

describe("pickGreeting", () => {
  const walk = (rules: GreetingRuleWithId[], days: number, userId = "u1") =>
    Array.from({ length: days }, (_, i) => {
      const pick = pickGreeting(ctx({ userId, dayNumber: i + 1 }), rules)!
      return `${pick.rule.id}#${pick.textIndex}`
    })

  it("takes the smallest rank, whatever the order", () => {
    const rules = [rule("everyday"), rule("rain", { rank: 6, when: { weather: "rain" } })]
    expect(pickGreeting(ctx(), rules)?.rule.id).toBe("everyday")
    const rainy = ctx({ weather: ["rain"] })
    expect(pickGreeting(rainy, rules)?.rule.id).toBe("rain")
    expect(matchingGreetingRules(rainy, rules).map((r) => r.id)).toEqual(["rain", "everyday"])
  })

  it("skips inactive and unknown rules, and returns null when none is left", () => {
    const rules = [
      rule("off", { active: false }),
      rule("newer", { layout: "hologram" as never }),
      rule("newer-condition", { when: { moon: "full" } as never }),
      rule("broken", { texts: null as never }),
    ]
    expect(pickGreeting(ctx(), rules)).toBeNull()
    expect(pickGreeting(ctx(), [])).toBeNull()
  })

  it("shows a first badge only what was written for it", () => {
    const everyday = rule("everyday")
    const first = ctx({ situation: "firstBadge", dayNumber: 1 })
    expect(pickGreeting(first, [everyday, rule("day-1", { when: { dayNumber: [1] } })])).toBeNull()
    const explains = rule("first", { rank: 1, when: { situation: "firstBadge" } })
    expect(matchingGreetingRules(first, [everyday, explains]).map((r) => r.id)).toEqual(["first"])
    expect(pickGreeting(ctx({ situation: "newBadge" }), [everyday])?.rule.id).toBe("everyday")
  })

  it("stays the same all day and doesn't depend on the rules' order", () => {
    const rules = [rule("a", { texts: texts(3) }), rule("b", { weight: 2 }), rule("c")]
    const morning = pickGreeting(ctx(), rules)
    const evening = pickGreeting(ctx({ now: new Date("2026-12-21T20:00:00Z") }), [
      ...rules,
    ].reverse())
    expect(evening?.rule.id).toBe(morning?.rule.id)
    expect(evening?.textIndex).toBe(morning?.textIndex)
  })

  it("gives people different orders", () => {
    const rules = [rule("a", { texts: texts(8) })]
    const orders = ["u1", "u2", "u3", "u4"].map((user) => walk(rules, 8, user).join())
    expect(new Set(orders).size).toBeGreaterThan(1)
  })

  it("shows each text as often as its weight says", () => {
    const rules = [rule("a", { texts: texts(2) }), rule("b", { weight: 2, texts: texts(2) })]
    const seen = walk(rules, 6)
    const count = (key: string) => seen.filter((k) => k === key).length
    expect(["a#0", "a#1", "b#0", "b#1"].map(count)).toEqual([1, 1, 2, 2])
  })

  it("never repeats on consecutive days, for any mix of weights", () => {
    const weights = [1, 2, 3, 10]
    for (const a of weights) {
      for (const b of weights) {
        for (const c of [0, ...weights]) {
          const rules = [rule("a", { weight: a }), rule("b", { weight: b })]
          if (c > 0) rules.push(rule("c", { weight: c, texts: texts(2) }))
          for (const user of ["u1", "u2", "u3"]) {
            const days = walk(rules, 60, user)
            const repeats = days.filter((key, i) => i > 0 && key === days[i - 1])
            expect(repeats, `weights ${a}/${b}/${c}`).toEqual([])
            expect(new Set(days).size).toBe(c > 0 ? 4 : 2)
          }
        }
      }
    }
  })

  it("doesn't repeat either when the hour and weekday rules come and go", () => {
    const rules = [
      rule("always", { texts: texts(2) }),
      rule("morning", { when: { hour: { from: 8, to: 12 } } }),
      rule("evening", { when: { hour: { from: 17, to: 21 } }, texts: texts(2) }),
      rule("monday", { when: { weekday: [1] } }),
      rule("wood", { when: { topWorkshop: "holz" }, weight: 2, texts: texts(3) }),
    ]
    for (let user = 0; user < 20; user++) {
      let last = ""
      for (let day = 1; day <= 40; day++) {
        // Every day at another hour, sometimes with days in between.
        const now = new Date(MONDAY_10.getTime() + (day * 29 + user) * 3_600_000)
        const topWorkshop = user % 2 === 0 ? "holz" : null
        const pick = pickGreeting(
          ctx({ userId: `u${user}`, now, dayNumber: day, topWorkshop }),
          rules
        )!
        const key = `${pick.rule.id}#${pick.textIndex}`
        expect(key, `user ${user}, day ${day}`).not.toBe(last)
        last = key
      }
    }
  })

  it("repeats a single text", () => {
    expect(walk([rule("a", { weight: 5 })], 3)).toEqual(["a#0", "a#0", "a#0"])
  })
})

describe("greetingsCanMeet", () => {
  const summer = { kind: "range", from: "06-01", to: "08-31" } as const
  const newYear = { kind: "range", from: "12-20", to: "01-06" } as const
  const secondSundayInMay = { kind: "nthWeekday", nth: 2, weekday: 7, month: 5 } as const

  it.each<[string, GreetingWhen, GreetingWhen]>([
    ["no conditions", {}, { weekday: [6] }],
    ["other kinds of conditions", { hour: { from: 9, to: 12 } }, { topWorkshop: "holz" }],
    ["a day over the end of the year", { date: newYear }, { date: { kind: "day", day: "01-02" } }],
    ["a date that moves", { date: secondSundayInMay }, { date: { kind: "day", day: "05-14" } }],
    ["snow in the frost", { weather: "snow" }, { weather: "frost" }],
    ["29 February", { date: { kind: "day", day: "02-29" } }, { weekday: [1] }],
  ])("can: %s", (_name, a, b) => {
    expect(greetingsCanMeet(a, b)).toBe(true)
    expect(greetingsCanMeet(b, a)).toBe(true)
  })

  it.each<[string, GreetingWhen, GreetingWhen]>([
    ["the first badge and any day", { situation: "firstBadge" }, {}],
    ["other weekdays", { weekday: [1, 2] }, { weekday: [6] }],
    ["hours one after the other", { hour: { from: 9, to: 12 } }, { hour: { from: 12, to: 14 } }],
    ["other seasons", { date: summer }, { date: newYear }],
    ["a Sunday and a Saturday", { date: secondSundayInMay }, { weekday: [6] }],
    ["a week that is too late", { date: secondSundayInMay }, { date: { kind: "day", day: "05-15" } }],
    ["other visits", { dayNumber: [10] }, { dayNumber: [1, 2] }],
  ])("can't: %s", (_name, a, b) => {
    expect(greetingsCanMeet(a, b)).toBe(false)
    expect(greetingsCanMeet(b, a)).toBe(false)
  })
})
