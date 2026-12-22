// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  GREETING_CONDITION_LABELS,
  greetingConditionProblem,
  isKnownGreetingRule,
  validateGreetingRule,
  type GreetingDate,
  type GreetingRule,
} from "@oww/shared"
import {
  CONDITION_DEFAULTS,
  RULE_FILTERS,
  draftProblems,
  draftToRule,
  groupByRank,
  isEditableCondition,
  listedCondition,
  matchesSearch,
  newRuleDraft,
  parseDayNumbers,
  ruleToDraft,
  showPlaceholders,
  storePlaceholders,
  tilesOf,
  toggleWeekday,
  unknownRuleReason,
  withDateKind,
  withLayout,
  withMonthDay,
  type RuleDraft,
} from "./greeting-draft"

const PICTURES = new Set(["default"])

function rule(over: Partial<GreetingRule> = {}): GreetingRule {
  return {
    name: "Regel",
    when: { weekday: [6] },
    rank: 7,
    layout: "standard",
    illustration: "default",
    texts: [{ title: "Hoi {name}!", line: "Zum {n}. Mal" }],
    active: true,
    ...over,
  }
}

function draft(over: Partial<GreetingRule> = {}): RuleDraft {
  return ruleToDraft(rule(over))!
}

function paths(d: RuleDraft): string[] {
  return draftProblems(d, PICTURES).map((p) => p.path)
}

describe("placeholders", () => {
  it("are shown in the admins' wording and stored in ours", () => {
    const stored = "Hoi {name}, zum {n}. Mal, {name}!"
    expect(showPlaceholders(stored)).toBe("Hoi {Vorname}, zum {Anzahl}. Mal, {Vorname}!")
    expect(storePlaceholders(showPlaceholders(stored))).toBe(stored)
  })

  it("names an unknown one as it was typed, never as it is stored", () => {
    const d = draft()
    d.texts = [{ title: "Hoi {Nachname}!", line: "{Vorname {Anzahl}" }]
    const messages = draftProblems(d, PICTURES).map((p) => p.message)
    expect(messages.some((m) => m.includes("{Nachname}"))).toBe(true)
    expect(messages.some((m) => m.includes("{Anzahl}"))).toBe(true)
    expect(messages.some((m) => m.includes("{n}"))).toBe(false)
  })

  it("refuses the stored spelling when an admin types it", () => {
    const d = draft()
    d.texts = [{ title: "Hoi {name}!", line: "" }]
    expect(paths(d)).toEqual(["texts.0.title"])
  })

  it("does not count towards the title's length", () => {
    const d = draft()
    d.texts = [{ title: "x".repeat(22) + "{Vorname}{Anzahl}", line: "" }]
    expect(paths(d)).toEqual([])
    d.texts = [{ title: "x".repeat(23) + "{Vorname}", line: "" }]
    expect(paths(d)).toEqual(["texts.0.title"])
  })
})

describe("rule ↔ draft", () => {
  it("round-trips every field and drops only what the server adds", () => {
    const stored = rule({
      weight: 2,
      layout: "steps",
      texts: [
        {
          title: "Hoi {name}!",
          line: "",
          tiles: [1, 2, 3].map((i) => ({ heading: `${i} {n}`, text: "{name}" })),
        },
      ],
    })
    const d = ruleToDraft({ ...stored, id: "x", modifiedBy: "u", modifiedAt: {} })!
    expect(d.texts[0].tiles![0]).toEqual({ heading: "1 {Anzahl}", text: "{Vorname}" })
    expect(draftToRule(d)).toEqual(stored)
  })

  it("keeps what this build doesn't know, so that it can't be saved away", () => {
    const stored = { ...rule(), when: { weekday: [6], moon: "full" }, sound: "gong" }
    const d = ruleToDraft(stored)!
    expect(draftToRule(d)).toEqual(stored)
    expect(paths(d)).toEqual(expect.arrayContaining(["when.moon", "sound"]))
  })

  it("gives up on a doc it has no fields for", () => {
    expect(ruleToDraft({ ...rule(), when: "always" })).toBeNull()
    expect(ruleToDraft({ ...rule(), texts: [{ title: 1 }] })).toBeNull()
    expect(ruleToDraft({ ...rule(), texts: undefined })).toBeNull()
  })

  it("keeps the tiles while another layout is tried, but doesn't store them", () => {
    const steps = withLayout(draft(), "steps")
    expect(steps.texts[0].tiles).toHaveLength(3)
    steps.texts[0].tiles![0] = { heading: "A", text: "B" }
    const back = withLayout(steps, "wimpel")
    expect(draftToRule(back).texts[0]).not.toHaveProperty("tiles")
    expect(tilesOf(withLayout(back, "steps").texts[0])[0]).toEqual({ heading: "A", text: "B" })
  })

  it("starts a new rule that only lacks its name", () => {
    expect(paths(newRuleDraft())).toEqual(["name"])
  })

  it("refuses a picture that has gone", () => {
    expect(paths(draft({ illustration: "weg" }))).toEqual(["illustration"])
    expect(paths(draft({ illustration: null }))).toEqual([])
  })
})

describe("conditions", () => {
  it("start valid and are editable", () => {
    for (const [key, value] of Object.entries(CONDITION_DEFAULTS)) {
      expect(greetingConditionProblem(key, value)).toBeNull()
      expect(isEditableCondition(key, value)).toBe(true)
    }
    expect(Object.keys(CONDITION_DEFAULTS).sort()).toEqual(
      Object.keys(GREETING_CONDITION_LABELS).sort(),
    )
  })

  it("stay editable while they are incomplete, not when they are unknown", () => {
    expect(isEditableCondition("weekday", [])).toBe(true)
    expect(isEditableCondition("dayNumber", [])).toBe(true)
    expect(isEditableCondition("hour", { from: 12, to: 9 })).toBe(true)
    expect(isEditableCondition("weekday", [8])).toBe(false)
    expect(isEditableCondition("hour", { from: 12 })).toBe(false)
    expect(isEditableCondition("date", { kind: "easter" })).toBe(false)
    expect(isEditableCondition("weather", "fog")).toBe(false)
    expect(isEditableCondition("moon", "full")).toBe(false)
  })

  it("an incomplete one can't be saved", () => {
    expect(paths(draft({ when: { weekday: [] } }))).toEqual(["when.weekday"])
    expect(paths(draft({ when: { hour: { from: 12, to: 9 } } }))).toEqual(["when.hour"])
  })

  it("reads day numbers however they are separated", () => {
    expect(parseDayNumbers("10, 25;50  10, 1'000,")).toEqual([10, 25, 50, 1000])
    expect(parseDayNumbers("")).toEqual([])
  })

  it("refuses day numbers there are none of, but lets them be corrected", () => {
    for (const typed of ["10.5", "0", "-3", "10001", "10, zwölf", ""]) {
      const dayNumber = parseDayNumbers(typed)
      expect(isEditableCondition("dayNumber", dayNumber)).toBe(true)
      expect(paths(draft({ when: { dayNumber } }))).toEqual(["when.dayNumber"])
    }
    expect(paths(draft({ when: { dayNumber: parseDayNumbers("10000") } }))).toEqual([])
  })

  it("toggles weekdays in order", () => {
    expect(toggleWeekday([6], 1)).toEqual([1, 6])
    expect(toggleWeekday([1, 6], 6)).toEqual([1])
  })

  it("carries a date over to another kind, always a valid one", () => {
    const dates: GreetingDate[] = [
      { kind: "day", day: "02-29" },
      { kind: "range", from: "12-20", to: "01-06" },
      { kind: "nthWeekday", nth: 2, weekday: 6, month: 6 },
    ]
    for (const date of dates) {
      for (const kind of ["day", "range", "nthWeekday"] as const) {
        expect(greetingConditionProblem("date", withDateKind(date, kind))).toBeNull()
      }
    }
    expect(withDateKind(dates[2], "day")).toEqual({ kind: "day", day: "06-01" })
  })

  it("moves the day into a shorter month", () => {
    expect(withMonthDay("01-31", { month: 2 })).toBe("02-29")
    expect(withMonthDay("01-31", { month: 4 })).toBe("04-30")
    expect(withMonthDay("06-01", { day: 9 })).toBe("06-09")
  })
})

describe("unknownRuleReason", () => {
  it("is null exactly for rules the kiosk can show", () => {
    expect(unknownRuleReason(rule())).toBeNull()
    for (const over of [
      { when: { moon: "full" } },
      { layout: "hologram" },
      { texts: [{ title: "{wetter}", line: "" }] },
      { rank: 9 },
      { when: null },
    ]) {
      const broken = { ...rule(), ...over }
      expect(isKnownGreetingRule(broken)).toBe(false)
      expect(unknownRuleReason(broken)).toBeTruthy()
    }
  })
})

describe("list", () => {
  it("sorts groups by rank and rules by name, numbers as numbers", () => {
    const groups = groupByRank([
      rule({ name: "10. Besuch", rank: 4 }),
      rule({ name: "Zuletzt", rank: 9 }),
      rule({ name: "5. Besuch", rank: 4 }),
      rule({ name: "Zuerst", rank: 1 }),
    ])
    expect(groups.map((g) => g.rank)).toEqual([1, 4, 9])
    expect(groups[1].rules.map((r) => r.name)).toEqual(["5. Besuch", "10. Besuch"])
  })

  it("sorts a doc without a name instead of failing", () => {
    const nameless = { ...rule(), name: undefined } as unknown as GreetingRule
    expect(groupByRank([rule(), nameless])[0].rules).toEqual([nameless, rule()])
  })

  it("puts every rule under exactly one topic", () => {
    const topics = RULE_FILTERS.filter((f) => !["all", "off"].includes(f.value))
    for (const r of [
      rule({ rank: 1 }),
      rule({ rank: 5 }),
      rule({ rank: 6 }),
      rule(),
      rule({ when: { topWorkshop: "holz" } }),
    ]) {
      expect(topics.filter((f) => f.matches(r))).toHaveLength(1)
    }
  })

  it("lists a condition only where it adds to the name", () => {
    expect(listedCondition(rule({ name: "samstag " }))).toBeNull()
    expect(listedCondition(rule({ name: "Wochenende" }))).toBe("Samstag")
    expect(listedCondition({ when: {} } as unknown as GreetingRule)).toBe("Immer")
  })

  it("searches name, sentence and texts, and survives a malformed doc", () => {
    expect(matchesSearch(rule(), " samstag ")).toBe(true)
    expect(matchesSearch(rule(), "{vorname}")).toBe(true)
    expect(matchesSearch(rule(), "regel")).toBe(true)
    expect(matchesSearch(rule(), "samstag  regel")).toBe(true)
    expect(matchesSearch(rule(), "sonntag")).toBe(false)
    expect(matchesSearch(rule(), "regel sonntag")).toBe(false)
    expect(
      matchesSearch({ name: "x" } as unknown as GreetingRule, "irgendwas"),
    ).toBe(false)
  })

  it("agrees with the server on what a saved draft is", () => {
    expect(validateGreetingRule(draftToRule(draft())).ok).toBe(true)
  })
})
