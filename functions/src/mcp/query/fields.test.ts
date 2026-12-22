// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { COLLECTIONS, ruleAt, specOfPath, type FieldRule } from "./fields";

/** Every approved path of a collection, e.g. `variants.unitPrice.member`. */
function paths(fields: Readonly<Record<string, FieldRule>>, prefix = ""): string[] {
  return Object.entries(fields).flatMap(([name, rule]) => [
    `${prefix}${name}`,
    ...(rule.kind === "map" || rule.kind === "idMap"
      ? paths(rule.fields, `${prefix}${name}.`)
      : []),
  ]);
}

describe("MCP field lists", () => {
  // Written out on purpose: adding a collection should stop someone here.
  it("offers exactly these collections", () => {
    expect(
      Object.values(COLLECTIONS)
        .map((spec) => spec.collection)
        .sort()
    ).to.deep.equal([
      "bills",
      "catalog",
      "checkouts",
      "items",
      "machine",
      "machine_reports",
      "memberships",
      "permission",
      "price_lists",
      "usage_machine",
      "users",
    ]);
    for (const path of [
      "audit_log/x",
      "operations_log/x",
      "tokens/x",
      "authentications/x",
      "loginCodes/x",
      "mcpSessions/x",
      "mcpTokens/x",
      "items/x",
      "memberships/m/invites/i",
    ]) {
      expect(specOfPath(path), path).to.equal(null);
    }
  });

  it("approves nothing that names or describes a person", () => {
    const personal =
      /(firstName|lastName|email$|phone|address|notes?$|reason$|message|reporterName|byName|\bby$|modifiedBy|createdBy|firebaseUid|receipt|iban|token)/i;
    for (const [name, spec] of Object.entries(COLLECTIONS)) {
      const all = paths(spec.fields);
      // A fixed code from our server, not a text; its values are listed.
      const allowed = ["notBilledReason"];
      expect(
        all.filter((p) => personal.test(p) && !allowed.includes(p) && !p.endsWith("grantedBy")),
        name
      ).to.deep.equal([]);
      expect(
        all.filter((p) => spec.hidden.includes(p)),
        name
      ).to.deep.equal([]);
    }
    // Names of people, and text a visitor can type.
    expect(ruleAt(COLLECTIONS.visits, "persons.name")).to.equal("list");
    expect(ruleAt(COLLECTIONS.visit_items, "description")).to.equal(undefined);
  });

  it("finds rules by path, and none on the prototype", () => {
    expect(ruleAt(COLLECTIONS.visits, "summary.totalPrice")).to.include({ kind: "value" });
    expect(ruleAt(COLLECTIONS.visits, "summary.secret")).to.equal(undefined);
    expect(ruleAt(COLLECTIONS.people, "permissions.laser.grantedAt")).to.equal("list");
    for (const path of ["constructor", "__proto__", "summary.constructor", "", "status.x"]) {
      expect(ruleAt(COLLECTIONS.visits, path), path).to.equal(undefined);
    }
  });
});
