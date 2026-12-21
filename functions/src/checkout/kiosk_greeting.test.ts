// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { DEFAULT_GREETING_TINT } from "@oww/shared";
import { landsOnGreeting, withCountdown } from "./kiosk_greeting";
import type { ChosenGreeting } from "../greetings/choose_greeting";
import type { OwnVisit } from "./greeting_context";

const CHOSEN: ChosenGreeting = {
  layout: "standard",
  title: "Hoi Mira!",
  line: "Schön, bisch da.",
  tiles: null,
  illustrationSvg: null,
  tint: DEFAULT_GREETING_TINT,
};

describe("withCountdown", () => {
  it("gives newcomers 8 s and the how-to, and regulars 5 s", () => {
    expect(withCountdown(CHOSEN, "So geht's", null, 4)).to.deep.equal({
      ...CHOSEN,
      countdownSeconds: 8,
      howto: "So geht's",
    });
    expect(withCountdown(CHOSEN, "So geht's", "newBadge", 5)).to.deep.equal({
      ...CHOSEN,
      countdownSeconds: 5,
      howto: null,
    });
  });

  it("never counts down on a first badge, whatever the content", () => {
    for (const layout of ["standard", "wimpel", "steps"] as const) {
      const greeting = withCountdown({ ...CHOSEN, layout }, "So geht's", "firstBadge", 0);
      expect(greeting).to.deep.include({ countdownSeconds: null, howto: null });
    }
  });
});

describe("landsOnGreeting", () => {
  const visit = (status: OwnVisit["status"]): OwnVisit => ({
    status,
    created: new Date(),
    workshops: [],
  });

  it("needs a complete profile and no open visit", () => {
    expect(landsOnGreeting(true, [])).to.equal(true);
    expect(landsOnGreeting(false, [])).to.equal(false);
    expect(landsOnGreeting(true, [visit("closed"), visit("open")])).to.equal(false);
  });

  it("greets past a visit that is paid at the terminal or cancelled", () => {
    expect(
      landsOnGreeting(true, [visit("awaiting_payment"), visit("cancelled")])
    ).to.equal(true);
  });
});
