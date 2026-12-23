// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Unit tests for the server-side bill recompute helpers.
 *
 * These pure functions are the structural defense against client-supplied
 * prices: closeCheckoutAndGetPayment writes the bill using the value
 * returned by recomputeSummary(), never the client-supplied summary.
 */

import { expect } from "chai";
import {
  assertUsageTypeAllowed,
  assertBadgeItemsBelongToOwner,
  entryFeeFor,
  isValidItem,
  priceCheckoutItems,
  recomputeSummary,
  resolvePersonUsageTypes,
} from "./close_checkout_and_get_payment";
import type {
  CheckoutItemEntity,
  CheckoutPersonEntity,
  ItemOrigin,
} from "../types/firestore_entities";

const adultPerson: CheckoutPersonEntity = {
  name: "Test User",
  email: "test@example.com",
  userType: "erwachsen",
};

const childPerson: CheckoutPersonEntity = {
  name: "Test Kid",
  email: "kid@example.com",
  userType: "kind",
};

// Mirror production: NFC usage carries type "machine"; manual/qr default
// to material. Bucketing is by `type`, not `origin` (issue #105).
function item(origin: ItemOrigin, totalPrice: number) {
  return {
    origin,
    type: origin === "nfc" ? "machine" : "material",
    totalPrice,
  };
}

describe("entryFeeFor", () => {
  // Issue #284: there is one standard fee per user type (the `regular`
  // row); the usage-type discount (USAGE_TYPE_DISCOUNTS in @oww/shared) is
  // the fractional multiplier applied on top.
  it("returns the standard regular fee when present", () => {
    const config = { erwachsen: { regular: 17.5 } };
    expect(entryFeeFor("erwachsen", "regular", config)).to.equal(17.5);
  });

  it("preserves explicit zero (not coerced)", () => {
    const config = { erwachsen: { regular: 0 } };
    expect(entryFeeFor("erwachsen", "regular", config)).to.equal(0);
  });

  it("applies the ermaessigt discount (half the standard fee)", () => {
    const config = {
      erwachsen: { regular: 5 },
      kind: { regular: 2.5 },
    };
    expect(entryFeeFor("erwachsen", "ermaessigt", config)).to.equal(2.5);
    expect(entryFeeFor("kind", "ermaessigt", config)).to.equal(1.25);
  });

  it("waives the entry fee for intern / volunteering / materialbezug / hangenmoos", () => {
    const config = { erwachsen: { regular: 5 } };
    expect(entryFeeFor("erwachsen", "intern", config)).to.equal(0);
    expect(entryFeeFor("erwachsen", "volunteering", config)).to.equal(0);
    expect(entryFeeFor("erwachsen", "materialbezug", config)).to.equal(0);
    expect(entryFeeFor("erwachsen", "hangenmoos", config)).to.equal(0);
  });

  // Issue #149: previously the function silently substituted hardcoded
  // fallback prices (15/7.5/30 CHF) when the config row was missing. Those
  // numbers diverged from the seeded production prices (5/2.5/5 CHF), so
  // a misconfigured `config/pricing` would have silently misbilled every
  // checkout. The new contract throws failed-precondition so the failure
  // surfaces in Cloud Functions logs and to the client immediately.
  describe("issue #149: fail loud on missing config row", () => {
    function expectThrows(fn: () => unknown, codeContains = "failed-precondition") {
      try {
        fn();
        throw new Error("expected throw, got success");
      } catch (err: any) {
        expect(err.code ?? "").to.contain(codeContains);
      }
    }

    it("throws when configFees is null", () => {
      expectThrows(() => entryFeeFor("erwachsen", "regular", null));
    });

    it("throws when userType absent in config", () => {
      const config = { kind: { regular: 8 } };
      expectThrows(() => entryFeeFor("erwachsen", "regular", config));
    });

    it("throws when the regular row is absent for the user type", () => {
      const config = { erwachsen: { ermaessigt: 5 } } as Record<string, Record<string, number>>;
      expectThrows(() => entryFeeFor("erwachsen", "materialbezug", config));
    });

    it("throws for unknown userType (no silent zero fallback)", () => {
      expectThrows(() => entryFeeFor("alien", "regular", null));
    });
  });
});

describe("isValidItem", () => {
  it("accepts a normal item", () => {
    expect(isValidItem({ quantity: 1, unitPrice: 5, totalPrice: 5 })).to.be.true;
  });

  it("rejects zero quantity", () => {
    expect(isValidItem({ quantity: 0, unitPrice: 5, totalPrice: 0 })).to.be.false;
  });

  it("rejects negative quantity", () => {
    expect(isValidItem({ quantity: -1, unitPrice: 5, totalPrice: -5 })).to.be.false;
  });

  it("rejects negative unitPrice (the discount-mint attack)", () => {
    expect(isValidItem({ quantity: 1, unitPrice: -100, totalPrice: -100 })).to.be.false;
  });

  it("rejects negative totalPrice", () => {
    expect(isValidItem({ quantity: 1, unitPrice: 5, totalPrice: -5 })).to.be.false;
  });

  it("accepts zero unitPrice (free item)", () => {
    expect(isValidItem({ quantity: 1, unitPrice: 0, totalPrice: 0 })).to.be.true;
  });

  it("rejects items with non-numeric fields", () => {
    expect(isValidItem({})).to.be.false;
    expect(isValidItem({ quantity: "5" as unknown as number, unitPrice: 1, totalPrice: 5 })).to.be.false;
  });

  it("rejects Infinity in any field (would otherwise pass `>= 0`)", () => {
    expect(isValidItem({ quantity: Infinity, unitPrice: 5, totalPrice: 100 })).to.be.false;
    expect(isValidItem({ quantity: 1, unitPrice: Infinity, totalPrice: 100 })).to.be.false;
    expect(isValidItem({ quantity: 1, unitPrice: 5, totalPrice: Infinity })).to.be.false;
    expect(isValidItem({ quantity: 1, unitPrice: 5, totalPrice: -Infinity })).to.be.false;
  });

  it("rejects NaN in any field (NaN comparisons are always false)", () => {
    expect(isValidItem({ quantity: NaN, unitPrice: 5, totalPrice: 100 })).to.be.false;
    expect(isValidItem({ quantity: 1, unitPrice: NaN, totalPrice: 100 })).to.be.false;
    expect(isValidItem({ quantity: 1, unitPrice: 5, totalPrice: NaN })).to.be.false;
  });
});

describe("recomputeSummary", () => {
  it("takes no tip that isn't a number", () => {
    for (const tip of ["5", NaN, Infinity]) {
      expect(recomputeSummary([], "regular", [], null, tip as number).totalPrice).to.equal(0);
    }
  });

  it("sums entry fees + items + tip with config-supplied fees", () => {
    const config = {
      erwachsen: { regular: 15, materialbezug: 0, intern: 0, hangenmoos: 15 },
    };
    const summary = recomputeSummary(
      [adultPerson],
      "regular",
      [item("nfc", 12.5), item("manual", 4.5)],
      config,
      2,
    );
    expect(summary.entryFees).to.equal(15);
    expect(summary.machineCost).to.equal(12.5);
    expect(summary.materialCost).to.equal(4.5);
    expect(summary.tip).to.equal(2);
    expect(summary.totalPrice).to.equal(34);
  });

  it("throws when pricing config missing (issue #149)", () => {
    // Previously this returned a hardcoded-fallback summary; the new
    // contract is to fail loud so a misconfigured `config/pricing` doc
    // surfaces immediately rather than silently misbilling.
    try {
      recomputeSummary([adultPerson, childPerson], "regular", [], null, 0);
      throw new Error("expected throw, got success");
    } catch (err: any) {
      expect(err.code ?? "").to.contain("failed-precondition");
    }
  });

  it("clamps negative tip to zero", () => {
    const config = {
      erwachsen: { regular: 15, materialbezug: 0, intern: 0, hangenmoos: 15 },
    };
    const summary = recomputeSummary([adultPerson], "regular", [], config, -50);
    expect(summary.tip).to.equal(0);
    expect(summary.totalPrice).to.equal(15);
  });

  it("ignores client summary entirely (the discount-mint defense)", () => {
    // Even if the client posted summary.totalPrice = 0.01 elsewhere, this
    // function only sees items + persons. The bill amount is whatever this
    // returns. There is no way for the client's number to influence it.
    const config = {
      erwachsen: { regular: 15, materialbezug: 0, intern: 0, hangenmoos: 15 },
    };
    const summary = recomputeSummary(
      [adultPerson],
      "regular",
      [item("manual", 100)],
      config,
      0,
    );
    expect(summary.totalPrice).to.equal(115);
  });

  it("returns zero summary for an empty checkout (no persons, no items)", () => {
    // No persons → no entryFeeFor lookup, so config can stay null without
    // tripping the new fail-loud check.
    const summary = recomputeSummary([], "regular", [], null, 0);
    expect(summary.totalPrice).to.equal(0);
    expect(summary.entryFees).to.equal(0);
  });

  it("rounds totals to centimes", () => {
    const config = {
      erwachsen: { regular: 12.345, materialbezug: 0, intern: 0, hangenmoos: 0 },
    };
    const summary = recomputeSummary([adultPerson], "regular", [], config, 0);
    // Per-person fee not rounded; total rounded to 2dp.
    expect(summary.totalPrice).to.equal(12.35);
  });

  it("treats nfc-origin items as machine cost and others as material cost", () => {
    const summary = recomputeSummary(
      [adultPerson],
      "regular",
      [
        item("nfc", 30),
        item("manual", 5),
        item("qr", 7),
      ],
      { erwachsen: { regular: 0, materialbezug: 0, intern: 0, hangenmoos: 0 } },
      0,
    );
    expect(summary.machineCost).to.equal(30);
    expect(summary.materialCost).to.equal(12);
    expect(summary.totalPrice).to.equal(42);
  });

  // Issue #105: a manually-entered machine-hour item (origin "manual",
  // type "machine") buckets as machine cost, not material — bucketing keys
  // on `type`, independent of how the item was entered.
  it("buckets a manual type:machine item as machine cost (issue #105)", () => {
    const summary = recomputeSummary(
      [adultPerson],
      "regular",
      [
        { type: "machine", totalPrice: 40 },
        { type: "material", totalPrice: 8 },
      ],
      { erwachsen: { regular: 0 } },
      0,
    );
    expect(summary.machineCost).to.equal(40);
    expect(summary.materialCost).to.equal(8);
  });

  // Regression for issue #284: usageType "intern" stores the RAW section
  // amounts but bills only the tip — entry, machine, and material are
  // waived. The raw amounts let the invoice render the standard prices
  // with a per-section "waived" note rather than a silent zero.
  it("stores raw amounts and waives everything but tip when usageType is intern", () => {
    const summary = recomputeSummary(
      [adultPerson],
      "intern",
      [
        item("nfc", 25),
        item("qr", 12),
      ],
      { erwachsen: { regular: 5 } },
      3,
    );
    // RAW (pre-discount) amounts.
    expect(summary.entryFees).to.equal(5);
    expect(summary.machineCost).to.equal(25);
    expect(summary.materialCost).to.equal(12);
    expect(summary.tip).to.equal(3);
    // NET: only the tip is billed.
    expect(summary.totalPrice).to.equal(3);
    // Discount = everything except the tip.
    expect(summary.discountAmount).to.equal(42);
  });

  // Regression for issue #284: usageType "volunteering" (Freiwilligengruppe)
  // waives entry + machine usage but still bills material and tip.
  it("waives entry + machine but bills material + tip when usageType is volunteering", () => {
    const summary = recomputeSummary(
      [adultPerson],
      "volunteering",
      [
        item("nfc", 25), // machine — waived
        item("qr", 12), // material — billed
      ],
      { erwachsen: { regular: 5 } },
      3,
    );
    // RAW amounts stored.
    expect(summary.entryFees).to.equal(5);
    expect(summary.machineCost).to.equal(25);
    expect(summary.materialCost).to.equal(12);
    expect(summary.tip).to.equal(3);
    // NET: material (12) + tip (3) only.
    expect(summary.totalPrice).to.equal(15);
    // Discount = entry (5) + machine (25).
    expect(summary.discountAmount).to.equal(30);
  });

  // Regression for issue #284: ermaessigt halves the entry fee but bills
  // machine + material + tip in full.
  it("halves the entry fee for ermaessigt", () => {
    const summary = recomputeSummary(
      [adultPerson],
      "ermaessigt",
      [item("nfc", 20), item("manual", 10)],
      { erwachsen: { regular: 6 } },
      0,
    );
    expect(summary.entryFees).to.equal(6); // raw
    expect(summary.machineCost).to.equal(20);
    expect(summary.materialCost).to.equal(10);
    // NET: 3 (half of 6) + 20 + 10 = 33.
    expect(summary.totalPrice).to.equal(33);
    expect(summary.discountAmount).to.equal(3);
  });

  it("applies no discount for usageType regular (discountAmount 0)", () => {
    const summary = recomputeSummary(
      [adultPerson],
      "regular",
      [item("nfc", 12.5), item("manual", 4.5)],
      { erwachsen: { regular: 15 } },
      2,
    );
    expect(summary.totalPrice).to.equal(34);
    expect(summary.discountAmount).to.equal(0);
  });

  // Issue #268: a person flagged `entryFeeWaivedToday` already paid the
  // daily usage fee earlier the same business day, so they contribute
  // nothing to the entry-fee section (neither raw nor net).
  describe("issue #268: daily-fee dedup (entryFeeWaivedToday)", () => {
    it("contributes zero entry fee for a waived person", () => {
      const summary = recomputeSummary(
        [{ ...adultPerson, entryFeeWaivedToday: true }],
        "regular",
        [item("manual", 4.5)],
        { erwachsen: { regular: 15 } },
        0,
      );
      // Entry fee zeroed; only the material item remains.
      expect(summary.entryFees).to.equal(0);
      expect(summary.totalPrice).to.equal(4.5);
    });

    it("charges only the non-waived persons in a mixed group", () => {
      const summary = recomputeSummary(
        [
          { ...adultPerson, entryFeeWaivedToday: true }, // already paid today
          childPerson, // first visit today
        ],
        "regular",
        [],
        { erwachsen: { regular: 15 }, kind: { regular: 7.5 } },
        0,
      );
      // Adult waived (0), child charged (7.5).
      expect(summary.entryFees).to.equal(7.5);
      expect(summary.totalPrice).to.equal(7.5);
    });

    it("charges everyone when nobody is waived", () => {
      const summary = recomputeSummary(
        [adultPerson, childPerson],
        "regular",
        [],
        { erwachsen: { regular: 15 }, kind: { regular: 7.5 } },
        0,
      );
      expect(summary.entryFees).to.equal(22.5);
      expect(summary.totalPrice).to.equal(22.5);
    });
  });
});

describe("assertUsageTypeAllowed (issue #284 loophole guards)", () => {
  function expectThrows(fn: () => unknown, codeContains = "failed-precondition") {
    try {
      fn();
      throw new Error("expected throw, got success");
    } catch (err: any) {
      expect(err.code ?? "").to.contain(codeContains);
    }
  }

  it("rejects materialbezug when there is machine usage", () => {
    expectThrows(() =>
      assertUsageTypeAllowed("materialbezug", {
        hasMachineUsage: true,
        hasMembershipItem: false,
      }),
    );
  });

  it("rejects machine usage when every person is Begleitung (issue #605)", () => {
    expectThrows(() =>
      assertUsageTypeAllowed("materialbezug", {
        persons: [{ usageType: "materialbezug" }, { usageType: "materialbezug" }],
        hasMachineUsage: true,
        hasMembershipItem: false,
      }),
    );
  });

  it("allows machine usage when one person is not Begleitung (issue #605)", () => {
    assertUsageTypeAllowed("regular", {
      persons: [{ usageType: "materialbezug" }, { usageType: "regular" }],
      hasMachineUsage: true,
      hasMembershipItem: false,
    });
  });

  it("allows materialbezug without machine usage", () => {
    // No throw.
    assertUsageTypeAllowed("materialbezug", {
      hasMachineUsage: false,
      hasMembershipItem: false,
    });
  });

  it("rejects intern when a membership is being bought", () => {
    expectThrows(() =>
      assertUsageTypeAllowed("intern", {
        hasMachineUsage: false,
        hasMembershipItem: true,
      }),
    );
  });

  it("allows intern without a membership purchase", () => {
    assertUsageTypeAllowed("intern", {
      hasMachineUsage: true,
      hasMembershipItem: false,
    });
  });

  it("does not constrain volunteering / regular", () => {
    assertUsageTypeAllowed("volunteering", {
      hasMachineUsage: true,
      hasMembershipItem: true,
    });
    assertUsageTypeAllowed("regular", {
      hasMachineUsage: true,
      hasMembershipItem: true,
    });
  });

  it("rejects intern when a PAID badge is being bought (zeroing loophole)", () => {
    expectThrows(() =>
      assertUsageTypeAllowed("intern", {
        hasMachineUsage: false,
        hasMembershipItem: false,
        hasPaidBadgeItem: true,
      }),
    );
  });

  it("allows intern with a gratis badge (nothing to zero)", () => {
    assertUsageTypeAllowed("intern", {
      hasMachineUsage: false,
      hasMembershipItem: false,
      hasPaidBadgeItem: false,
    });
  });
});

describe("priceCheckoutItems: Keramik-Brennen as a service (issue #685)", () => {
  // A firing pickup is a pure Materialbezug, charged at the price on the slip.
  function brennen(type: "service" | "machine"): CheckoutItemEntity {
    return {
      workshop: "keramik",
      description: "Brennen",
      origin: "manual",
      type,
      catalogId: null,
      variantId: "pauschal",
      created: null as unknown as CheckoutItemEntity["created"],
      quantity: 1,
      unitPrice: 22.2,
      totalPrice: 22.2,
      pricingModel: "direct",
    } as CheckoutItemEntity;
  }
  const args = {
    persons: [adultPerson],
    configFees: { erwachsen: { regular: 15 } },
    membershipCatalogId: null,
    tip: 0,
  };

  it("allows materialbezug and bills only the firing (no entry fee)", () => {
    const { summary } = priceCheckoutItems({
      ...args,
      usageType: "materialbezug",
      items: [brennen("service")],
    });
    expect(summary.materialCost).to.equal(22.2);
    expect(summary.machineCost).to.equal(0);
    expect(summary.totalPrice).to.equal(22.2);
  });

  it("bills the firing for volunteering (not waived like machines)", () => {
    const { summary } = priceCheckoutItems({
      ...args,
      usageType: "volunteering",
      items: [brennen("service")],
    });
    expect(summary.totalPrice).to.equal(22.2);
  });

  it("still rejects materialbezug for a machine-typed item (issue #628 guard)", () => {
    expect(() =>
      priceCheckoutItems({
        ...args,
        usageType: "materialbezug",
        items: [brennen("machine")],
      }),
    ).to.throw(/alle Personen sind als „Begleitung \/ nur Materialbezug“ erfasst/);
  });
});

describe("assertBadgeItemsBelongToOwner (badge needs an identified owner)", () => {
  const userRef = { id: "u1" } as never;

  it("rejects badge items on a null-userId (anonymous) checkout", () => {
    try {
      assertBadgeItemsBelongToOwner(
        [{ tokenId: "04c339aa1e1890" }],
        null,
      );
      throw new Error("expected throw, got success");
    } catch (err: any) {
      expect(err.code ?? "").to.contain("failed-precondition");
    }
  });

  it("passes with an identified owner or without badge items", () => {
    assertBadgeItemsBelongToOwner([{ tokenId: "04c339aa1e1890" }], userRef);
    assertBadgeItemsBelongToOwner([{}], null);
    assertBadgeItemsBelongToOwner([], null);
  });
});

describe("resolvePersonUsageTypes (issue #605)", () => {
  const ownerRef = { id: "owner" } as never;
  const owner: CheckoutPersonEntity = { ...adultPerson, userRef: ownerRef };
  const BOTH = ["volunteering", "intern"] as const;

  function expectCode(fn: () => unknown, code: string, message?: RegExp) {
    try {
      fn();
      throw new Error("expected throw, got success");
    } catch (err: any) {
      expect(err.code ?? "").to.contain(code);
      if (message) expect(err.message).to.match(message);
    }
  }

  it("keeps each person's own type and derives the visit's", () => {
    const { persons, usageType } = resolvePersonUsageTypes(
      [
        { ...owner, usageType: "materialbezug" },
        { ...childPerson, usageType: "regular" },
      ],
      "owner",
      BOTH,
    );
    expect(persons.map((p) => p.usageType)).to.deep.equal(["materialbezug", "regular"]);
    expect(usageType).to.equal("regular");
  });

  it("derives Begleitung when every person has it", () => {
    const { usageType } = resolvePersonUsageTypes(
      [
        { ...adultPerson, usageType: "materialbezug" },
        { ...childPerson, usageType: "materialbezug" },
      ],
      null,
      [],
    );
    expect(usageType).to.equal("materialbezug");
  });

  it("derives the owner's owner-only type while alone", () => {
    const { usageType } = resolvePersonUsageTypes(
      [{ ...owner, usageType: "volunteering" }],
      "owner",
      BOTH,
    );
    expect(usageType).to.equal("volunteering");
  });

  it("requires a usage type on every person", () => {
    expectCode(
      () => resolvePersonUsageTypes([{ ...owner, usageType: "regular" }, childPerson], "owner", BOTH),
      "invalid-argument",
      /Nutzungsart pro Person fehlt/,
    );
    expectCode(() => resolvePersonUsageTypes([adultPerson], null, []), "invalid-argument");
  });

  it("refuses an unknown usage type", () => {
    expectCode(
      () => resolvePersonUsageTypes([{ ...adultPerson, usageType: "bogus" as never }], null, []),
      "invalid-argument",
    );
  });

  it("refuses an owner-only type on a non-owner line", () => {
    expectCode(
      () =>
        resolvePersonUsageTypes(
          [{ ...owner, usageType: "regular" }, { ...childPerson, usageType: "intern" }],
          "owner",
          BOTH,
        ),
      "invalid-argument",
      /nur für die angemeldete Person/,
    );
  });

  it("refuses Interne Nutzung on the owner line while others are present (CHK-52)", () => {
    expectCode(
      () =>
        resolvePersonUsageTypes(
          [{ ...owner, usageType: "intern" }, { ...childPerson, usageType: "regular" }],
          "owner",
          BOTH,
        ),
      "invalid-argument",
      /solange weitere Personen erfasst sind/,
    );
  });

  it("keeps a volunteer's Freiwilligengruppe next to visitors (CHK-29)", () => {
    const { persons, usageType } = resolvePersonUsageTypes(
      [{ ...owner, usageType: "volunteering" }, { ...childPerson, usageType: "regular" }],
      "owner",
      ["volunteering"],
    );
    expect(persons.map((p) => p.usageType)).to.deep.equal(["volunteering", "regular"]);
    expect(usageType).to.equal("volunteering");
  });

  it("refuses a group type for an account outside its group (CHK-53)", () => {
    expectCode(
      () => resolvePersonUsageTypes([{ ...owner, usageType: "volunteering" }], "owner", ["intern"]),
      "invalid-argument",
      /nicht freigeschaltet/,
    );
    expectCode(
      () => resolvePersonUsageTypes([{ ...owner, usageType: "intern" }], "owner", []),
      "invalid-argument",
      /nicht freigeschaltet/,
    );
  });

  it("refuses an owner-only type without an owner (guest check-in)", () => {
    expectCode(
      () => resolvePersonUsageTypes([{ ...adultPerson, usageType: "volunteering" }], null, []),
      "invalid-argument",
    );
  });

  it("does not treat a userRef of someone else as the owner", () => {
    expectCode(
      () =>
        resolvePersonUsageTypes(
          [{ ...adultPerson, userRef: { id: "other" } as never, usageType: "intern" }],
          "owner",
          BOTH,
        ),
      "invalid-argument",
    );
  });
});
