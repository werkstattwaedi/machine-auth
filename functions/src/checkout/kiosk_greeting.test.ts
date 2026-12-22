// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import {
  builtInContent,
  fillContent,
  landsOnGreeting,
  type GreetingContent,
} from "./kiosk_greeting";
import type { OwnVisit } from "./greeting_context";

const ctx = (
  presenceDays: number,
  situation?: "firstBadge" | "newBadge" | "membership"
) => ({ firstName: "Mira", presenceDays, dayNumber: presenceDays + 1, situation });

describe("fillContent", () => {
  it("gives newcomers 8 s and the how-to, and regulars 5 s", () => {
    const fifthDay = fillContent(ctx(4), builtInContent(undefined));
    expect(fifthDay.countdownSeconds).to.equal(8);
    expect(fifthDay.howto).to.be.a("string");
    const sixthDay = fillContent(ctx(5), builtInContent(undefined));
    expect(sixthDay.countdownSeconds).to.equal(5);
    expect(sixthDay.howto).to.equal(null);
  });

  it("never counts down on a first badge, whatever the content", () => {
    for (const content of [
      builtInContent("firstBadge"),
      builtInContent(undefined),
    ]) {
      const g = fillContent(ctx(0, "firstBadge"), content);
      expect(g.countdownSeconds).to.equal(null);
      expect(g.howto).to.equal(null);
    }
  });

  it("fills every slot", () => {
    const content: GreetingContent = {
      ...builtInContent(undefined),
      layout: "steps",
      text: {
        title: "Hoi {name}!",
        line: "Tag {n}",
        tiles: [{ heading: "{n}", text: "{name}" }],
      },
    };
    expect(fillContent(ctx(9), content)).to.deep.include({
      title: "Hoi Mira!",
      line: "Tag 10",
      tiles: [{ heading: "10", text: "Mira" }],
    });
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
