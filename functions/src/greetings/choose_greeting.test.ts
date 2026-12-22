// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import {
  BUILT_IN_FIRST_BADGE,
  DEFAULT_GREETING_SETTINGS,
  DEFAULT_GREETING_TINT,
  type GreetingRuleWithId,
} from "@oww/shared";
import { chooseGreeting, type GreetingMaterial, type GreetingPerson } from "./choose_greeting";

const NOW = new Date("2026-12-21T09:00:00Z");

const LENA: GreetingPerson = {
  userId: "u1",
  firstName: "Lena",
  dayNumber: 50,
  situation: null,
  topWorkshop: null,
};

function rule(over: Partial<GreetingRuleWithId>): GreetingRuleWithId {
  return {
    id: "r1",
    name: "r1",
    when: {},
    rank: 7,
    layout: "standard",
    illustration: null,
    texts: [{ title: "Sali {name}!", line: "Los gaht's!" }],
    active: true,
    ...over,
  };
}

function material(rules: GreetingRuleWithId[], over: Partial<GreetingMaterial> = {}): GreetingMaterial {
  return {
    content: {
      rules,
      illustrations: new Map([
        [
          "cup",
          { name: "Pokal", tint: "#fff4d1", svg: "<svg><g id=\"{n}\"/><text>{n} {name}</text></svg>" },
        ],
      ]),
      settings: DEFAULT_GREETING_SETTINGS,
    },
    weather: null,
    ...over,
  };
}

describe("chooseGreeting", () => {
  it("fills texts and picture; only the picture is escaped", () => {
    const greeting = chooseGreeting(
      { ...LENA, firstName: "L<b>" },
      material([
        rule({
          when: { dayNumber: [50] },
          layout: "wimpel",
          illustration: "cup",
          texts: [{ title: "{n}. Bsuech, {name}!", line: "Merci, {name}." }],
        }),
      ]),
      NOW
    );
    expect(greeting).to.deep.equal({
      layout: "wimpel",
      title: "50. Bsuech, L<b>!",
      line: "Merci, L<b>.",
      tiles: null,
      illustrationSvg: '<svg><g id="{n}"/><text>50 L&lt;b&gt;</text></svg>',
      tint: "#fff4d1",
    });
  });

  it("shows no picture when the rule has none or its picture is gone", () => {
    for (const illustration of [null, "deleted"]) {
      const greeting = chooseGreeting(LENA, material([rule({ illustration })]), NOW);
      expect(greeting.title).to.equal("Sali Lena!");
      expect(greeting.illustrationSvg).to.equal(null);
      expect(greeting.tint).to.equal(DEFAULT_GREETING_TINT);
    }
  });

  it("applies the stored thresholds to the measurement", () => {
    const weather = {
      measuredAt: NOW.getTime(),
      temperatureC: 5,
      maxTodayC: 6,
      rain60Mm: 0.2,
    };
    const rules = [rule({ when: { weather: "rain" }, rank: 6 })];
    expect(chooseGreeting(LENA, material(rules, { weather }), NOW).title).to.equal("Sali Lena!");
    const drier = material(rules, { weather });
    drier.content.settings = {
      ...DEFAULT_GREETING_SETTINGS,
      weather: { ...DEFAULT_GREETING_SETTINGS.weather, rainMm: 0.3 },
    };
    expect(chooseGreeting(LENA, drier, NOW).title).to.equal("Hoi Lena!");
  });

  it("falls back to the built-in texts", () => {
    expect(chooseGreeting({ ...LENA, firstName: undefined }, material([]), NOW)).to.deep.equal({
      layout: "standard",
      title: "Hoi!",
      line: "Schön, bisch da.",
      tiles: null,
      illustrationSvg: null,
      tint: DEFAULT_GREETING_TINT,
    });
    const first = chooseGreeting({ ...LENA, situation: "firstBadge", dayNumber: 1 }, material([]), NOW);
    expect(first.layout).to.equal("steps");
    expect(first.title).to.equal("Dein Badge funktioniert, Lena!");
    expect(first.tiles).to.deep.equal(BUILT_IN_FIRST_BADGE.tiles);
  });
});
