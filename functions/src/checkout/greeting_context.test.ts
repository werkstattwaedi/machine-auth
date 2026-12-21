// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { summarizeVisits, type OwnVisit } from "./greeting_context";

const NOW = new Date("2026-12-21T09:00:00Z"); // Monday 10:00 in Zurich

const visit = (
  created: string,
  workshops: string[] = [],
  status: OwnVisit["status"] = "closed"
): OwnVisit => ({ status, created: new Date(created), workshops });

describe("summarizeVisits", () => {
  it("counts each earlier day once, and not today", () => {
    const s = summarizeVisits(
      [
        visit("2026-12-18T09:00:00Z"),
        visit("2026-12-18T15:00:00Z"),
        visit("2026-12-19T09:00:00Z"),
        visit("2026-12-21T08:00:00Z"),
      ],
      NOW
    );
    expect(s).to.include({ day: "2026-12-21", presenceDays: 2, dayNumber: 3 });
  });

  it("counts days from 03:00 to 03:00 in Zurich", () => {
    const at0259 = visit("2026-12-21T01:59:00Z");
    const at0300 = visit("2026-12-21T02:00:00Z");
    expect(summarizeVisits([at0259], NOW).presenceDays).to.equal(1);
    expect(summarizeVisits([at0300], NOW).presenceDays).to.equal(0);
    // Late on Sunday and after midnight are the same workshop day.
    expect(
      summarizeVisits([visit("2026-12-20T20:00:00Z"), at0259], NOW).presenceDays
    ).to.equal(1);
    // At 02:30 it is still Sunday: that evening's visit is today's.
    expect(
      summarizeVisits(
        [visit("2026-12-20T20:00:00Z")],
        new Date("2026-12-21T01:30:00Z")
      )
    ).to.include({ day: "2026-12-20", presenceDays: 0 });
  });

  it("leaves out cancelled visits, but not their replacement", () => {
    const cancelled = visit("2026-12-18T09:00:00Z", ["holz"], "cancelled");
    expect(summarizeVisits([cancelled], NOW).presenceDays).to.equal(0);
    expect(
      summarizeVisits([cancelled, visit("2026-12-18T09:00:00Z")], NOW)
        .presenceDays
    ).to.equal(1);
  });

  it("counts an earlier visit still awaiting its payment", () => {
    expect(
      summarizeVisits([visit("2026-12-18T09:00:00Z", [], "awaiting_payment")], NOW)
        .presenceDays
    ).to.equal(1);
  });

  it("ignores a visit without a date", () => {
    expect(
      summarizeVisits([{ status: "closed", created: null, workshops: [] }], NOW)
        .presenceDays
    ).to.equal(0);
  });

  describe("topWorkshop", () => {
    const days = (...workshops: string[][]) =>
      workshops.map((w, i) =>
        visit(`2026-12-${String(20 - i).padStart(2, "0")}T09:00:00Z`, w)
      );
    const top = (visits: OwnVisit[]) => summarizeVisits(visits, NOW).topWorkshop;

    it("is the most frequent one, once a day", () => {
      expect(top(days(["holz"], ["metall"], ["metall"]))).to.equal("metall");
      expect(
        top([
          ...days(["holz"], ["holz"], ["metall"]),
          visit("2026-12-18T10:00:00Z", ["metall"]),
          visit("2026-12-18T11:00:00Z", ["metall"]),
        ])
      ).to.equal("holz");
    });

    it("prefers the most recently visited of a tie, in any input order", () => {
      const tied = days(["glas"], ["stein"], ["stein"], ["glas"]);
      expect(top(tied)).to.equal("glas");
      expect(top([...tied].reverse())).to.equal("glas");
    });

    it("needs three days and a workshop", () => {
      expect(top(days(["holz"], ["holz"]))).to.equal(null);
      expect(top(days(["holz"], [], []))).to.equal("holz");
      expect(top(days([], ["diverses"], ["unknown"]))).to.equal(null);
    });

    it("looks at the last ten days only", () => {
      const recent = Array.from({ length: 10 }, (_, i) =>
        i < 4 ? ["textil"] : []
      );
      const old = Array.from({ length: 6 }, () => ["holz"]);
      expect(top(days(...recent, ...old))).to.equal("textil");
    });
  });
});
