// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { readFileSync } from "fs";
import { join } from "path";
import { COLLECTION_NAMES, COLLECTIONS, collectionOf, ruleAt, type FieldRules } from "./fields";

/** Every plain path of a collection, e.g. `variants.unitPrice.member`. */
function plainPaths(fields: FieldRules, prefix = ""): string[] {
  return Object.entries(fields).flatMap(([name, rule]) => {
    if (rule.kind === "hidden") return [];
    return [
      `${prefix}${name}`,
      ...("fields" in rule ? plainPaths(rule.fields, `${prefix}${name}.`) : []),
    ];
  });
}

type Schema = { [key: string]: Schema | string } | Schema[] | string;

/** firestore/schema.jsonc without its comments and trailing commas. */
function firestoreSchema(): Record<string, Schema> {
  const source = readFileSync(join(process.cwd(), "../firestore/schema.jsonc"), "utf8");
  const TEXT = '"(?:\\\\.|[^"\\\\])*"';
  return JSON.parse(
    source
      .replace(new RegExp(`(${TEXT})|//.*|/\\*[^]*?\\*/`, "g"), "$1")
      .replace(new RegExp(`(${TEXT})|,(?=\\s*[}\\]])`, "g"), "$1")
  );
}

/** The fields of an entry, below the `{id}` or the `[…]` they are in. */
function entryOf(schema: Schema): Schema {
  if (Array.isArray(schema)) return entryOf(schema[0]);
  if (typeof schema === "string") return schema;
  const [key, ...more] = Object.keys(schema);
  return more.length === 0 && /^[{<]/.test(key) ? entryOf(schema[key]) : schema;
}

/** Schema fields without a decision, and decisions about no schema field. */
function differences(
  schema: Schema,
  fields: FieldRules,
  omitted: readonly string[],
  collection: string,
  prefix = ""
): string[] {
  const entry = entryOf(schema);
  // The parts have no decision if the schema doesn't write them out.
  if (typeof entry === "string") return [`${prefix.slice(0, -1)} has no parts in the schema`];
  const known = Object.entries(entry).flatMap(([name, below]) => {
    const path = `${prefix}${name}`;
    const rule = fields[name];
    if (collectionOf(`${collection}/x/${path}/x`)) return [];
    if (omitted.includes(path)) return rule ? [`${path} is both`] : [];
    if (!rule) return [`${path} has no decision`];
    if ("fields" in rule) return differences(below, rule.fields, omitted, collection, `${path}.`);
    const whole = rule.kind === "hidden" || typeof entryOf(below) === "string";
    return whole ? [] : [`${path} has parts in the schema`];
  });
  const listed = [
    ...Object.keys(fields)
      .filter((name) => fields[name].kind !== "synthetic")
      .map((name) => `${prefix}${name}`),
    ...omitted.filter((path) => path.slice(0, path.lastIndexOf(".") + 1) === prefix),
  ];
  const gone = listed.filter((path) => !(path.slice(prefix.length) in entry));
  return [...known, ...gone.map((path) => `${path} is not in the schema`)];
}

describe("MCP field lists", () => {
  // Written out on purpose: adding a collection should stop someone here. One
  // inside another also needs a change to the pattern in the web app's
  // frame/runtime.js, which only knows /items/.
  it("offers exactly these collections", () => {
    expect([...COLLECTION_NAMES].sort()).to.deep.equal([
      "bills",
      "catalog",
      "checkouts",
      "checkouts/items",
      "greeting_illustrations",
      "greeting_rules",
      "machine",
      "machine_reports",
      "memberships",
      "permission",
      "price_lists",
      "tokens",
      "usage_machine",
      "users",
    ]);
    for (const path of [
      "audit_log/x",
      "operations_log/x",
      "authentications/x",
      "loginCodes/x",
      "mcpSessions/x",
      "mcpTokens/x",
      "items/x",
      "memberships/m/invites/i",
      "constructor/x",
      "users",
    ]) {
      expect(collectionOf(path), path).to.equal(null);
    }
    expect(collectionOf("checkouts/c/items/i")).to.equal("checkouts/items");
  });

  it("decides about every field of the Firestore schema, and about no other", () => {
    const schema = firestoreSchema();
    for (const name of COLLECTION_NAMES) {
      const at = name
        .split("/")
        .reduce<Schema>((s, key) => (entryOf(s) as Record<string, Schema>)[key], schema);
      const { fields, omitted } = COLLECTIONS[name];
      expect(differences(at, fields, omitted, name), name).to.deep.equal([]);
    }
  });

  it("notices a field that gets or loses parts", () => {
    const { fields, omitted } = COLLECTIONS.checkouts;
    const schema = entryOf(firestoreSchema().checkouts) as Record<string, Schema>;
    const changed = { ...schema, persons: "[CheckoutPerson]", status: { name: "string" } };
    expect(differences(changed, fields, omitted, "checkouts")).to.have.members([
      "persons has no parts in the schema",
      "status has parts in the schema",
    ]);
  });

  it("makes nothing plain that names or describes a person", () => {
    const personal =
      /(firstName|lastName|email$|phone|address|notes?$|reason$|message|reporterName|byName|modifiedBy|createdBy|firebaseUid|receipt|iban|token)/i;
    // Fixed codes from our server, not texts; their values are listed. The
    // parts of the address are hidden one by one.
    const allowed = [
      "notBilledReason",
      "emailSkippedReason",
      "billingAddress",
      "persons.billingAddress",
    ];
    for (const [name, spec] of Object.entries(COLLECTIONS)) {
      expect(
        plainPaths(spec.fields).filter((p) => personal.test(p) && !allowed.includes(p)),
        name
      ).to.deep.equal([]);
    }
    // Names of people, and text a visitor can type.
    expect(ruleAt(COLLECTIONS.users, "billingAddress.street")).to.include({ kind: "hidden" });
    expect(ruleAt(COLLECTIONS["checkouts/items"], "description")).to.include({ kind: "hidden" });
    expect(plainPaths(COLLECTIONS.checkouts.fields)).not.to.include("persons.name");
  });

  it("finds rules by path, and none on the prototype", () => {
    expect(ruleAt(COLLECTIONS.checkouts, "summary.totalPrice")).to.include({ kind: "value" });
    expect(ruleAt(COLLECTIONS.checkouts, "summary.secret")).to.equal(undefined);
    expect(ruleAt(COLLECTIONS.checkouts, "persons.name")).to.equal("list");
    expect(ruleAt(COLLECTIONS.users, "permissions.laser.grantedAt")).to.equal("list");
    expect(ruleAt(COLLECTIONS.bills, "_synthetic.status")).to.include({ kind: "derived" });
    for (const path of ["constructor", "__proto__", "summary.constructor", "", "status.x"]) {
      expect(ruleAt(COLLECTIONS.checkouts, path), path).to.equal(undefined);
    }
  });
});
