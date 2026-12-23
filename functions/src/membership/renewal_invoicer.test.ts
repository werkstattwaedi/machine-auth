// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { renewalRunFor } from "./renewal_invoicer";

describe("renewalRunFor", () => {
  const run = (validUntil: string, now: string) =>
    renewalRunFor(new Date(validUntil), new Date(now))?.toISOString() ?? null;

  it("is the first run at 4 in the morning that is less than 30 days before the end", () => {
    // Ends on 31 July at 23:59:59: on 1 July at 4 there are 30.8 days left.
    expect(run("2027-07-31T21:59:59Z", "2027-01-10T12:00:00Z")).to.equal("2027-07-02T02:00:00.000Z");
    // Across the change to winter time.
    expect(run("2026-11-10T22:59:59Z", "2026-06-01T12:00:00Z")).to.equal("2026-10-12T02:00:00.000Z");
  });

  it("takes the second night if the first is over", () => {
    expect(run("2027-07-31T21:59:59Z", "2027-07-02T08:00:00Z")).to.equal("2027-07-03T02:00:00.000Z");
  });

  it("is null once no run finds it, though 28 days are left", () => {
    expect(run("2027-07-31T21:59:59Z", "2027-07-03T12:00:00Z")).to.equal(null);
    expect(run("2027-07-31T21:59:59Z", "2027-07-25T12:00:00Z")).to.equal(null);
  });
});
