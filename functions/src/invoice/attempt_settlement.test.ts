// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { personsKey } from "./attempt_settlement";
import type { CheckoutPersonEntity } from "../types/firestore_entities";

describe("personsKey", () => {
  const ada: CheckoutPersonEntity = {
    name: "Ada L",
    email: "",
    userType: "erwachsen",
    usageType: "regular",
  };

  it("sees a changed person, but not a line that only got its id (#872)", () => {
    const priced = personsKey([ada]);
    expect(personsKey([{ ...ada, lineId: "l1" }])).to.equal(priced);
    expect(personsKey([{ ...ada, usageType: "ermaessigt" }])).to.not.equal(priced);
    expect(personsKey([ada, ada])).to.not.equal(priced);
    expect(personsKey(undefined)).to.equal(personsKey([]));
  });
});
