// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { randomBytes } from "crypto";
import { HANDLE_KEY_BYTES, findSealed, handleCodec } from "./handles";

const KEY = randomBytes(HANDLE_KEY_BYTES);
const UID = "abcdefghijABCDEFGHIJ12345678";
const codecOf = (sessionId = "s1", owner = "admin", key: Uint8Array = KEY) =>
  handleCodec(key, sessionId, owner);

describe("MCP handles", () => {
  it("gives a record the same handle every time, and opens it again", async () => {
    const codec = await codecOf();
    const handle = codec.record(`users/${UID}`)!;
    expect(handle).to.match(/^users\/[A-Za-z0-9_-]+$/);
    expect(handle.length).to.be.lessThan(70);
    expect(handle).not.to.contain(UID);
    expect(codec.record(`users/${UID}`)).to.equal(handle);
    expect((await codecOf()).record(`users/${UID}`)).to.equal(handle);
    expect(codec.open(handle)).to.deep.equal({
      type: "record",
      collection: "users",
      path: `users/${UID}`,
    });
  });

  it("encrypts a path in place, each id for itself", async () => {
    const codec = await codecOf();
    const line = codec.record("checkouts/c1/items/i1")!;
    expect(line).to.match(/^checkouts\/[\w-]+\/items\/[\w-]+$/);
    expect(line.startsWith(`${codec.record("checkouts/c1")}/items/`)).to.equal(true);
    expect(codec.open(line)).to.deep.equal({
      type: "record",
      collection: "checkouts/items",
      path: "checkouts/c1/items/i1",
    });
    // A line cannot be moved to another checkout.
    const [, , , id] = line.split("/");
    expect(codec.open(`${codec.record("checkouts/c2")}/items/${id}`)).to.equal(null);
  });

  it("encrypts a hidden value itself: equal values look equal", async () => {
    const codec = await codecOf();
    for (const value of [
      "Müller",
      "",
      "x".repeat(2000),
      5,
      true,
      { date: "2026-03-31T12:00:00Z" },
    ]) {
      const sealed = codec.hidden(value);
      expect(sealed).to.match(/^hidden_[A-Za-z0-9_-]+$/);
      expect(codec.hidden(value)).to.equal(sealed);
      expect(codec.open(sealed)).to.deep.equal({ type: "hidden", value });
    }
    expect(codec.hidden("5")).not.to.equal(codec.hidden(5));
    expect(codec.hidden("Li").length).to.equal(codec.hidden("Zgraggen-Oberholzer").length);
    expect((await codecOf("s2")).hidden("Müller")).not.to.equal(codec.hidden("Müller"));
  });

  it("refuses another session, another owner and another key", async () => {
    const codec = await codecOf();
    for (const sealed of [codec.record("bills/b1")!, codec.hidden("Müller")]) {
      expect((await codecOf("s2")).open(sealed)).to.equal(null);
      expect((await codecOf("s1", "other")).open(sealed)).to.equal(null);
      expect((await codecOf("s1", "admin", randomBytes(HANDLE_KEY_BYTES))).open(sealed)).to.equal(
        null
      );
    }
  });

  it("refuses a changed handle, whatever was changed", async () => {
    const codec = await codecOf();
    const handle = codec.record("bills/b1")!;
    const sealed = handle.slice("bills/".length);
    for (let i = 0; i < sealed.length; i++) {
      const other = sealed[i] === "A" ? "B" : "A";
      expect(
        codec.open(`bills/${sealed.slice(0, i)}${other}${sealed.slice(i + 1)}`),
        `at ${i}`
      ).to.equal(null);
    }
    // The collection is part of what is sealed.
    for (const start of ["users/", "hidden_", "tokens/", `${handle}/items/`]) {
      expect(codec.open(start + sealed), start).to.equal(null);
    }
    expect(codec.open(`users/${codec.hidden("Müller").slice("hidden_".length)}`)).to.equal(null);
    for (const bad of ["", "bills/", "bills/x", "bills/b1", "Erika", `${handle}A`, ` ${handle}`]) {
      expect(codec.open(bad), bad).to.equal(null);
    }
  });

  it("has no handle for a document that cannot be queried", async () => {
    const codec = await codecOf();
    for (const path of [
      "authentications/04a1",
      "authentications/x",
      "audit_log/x",
      "users/u/savedPersons/p",
    ]) {
      expect(codec.record(path), path).to.equal(null);
    }
  });

  it("finds what is encrypted inside a text", async () => {
    const codec = await codecOf();
    const all = [
      codec.record("users/u1")!,
      codec.record("checkouts/c1/items/i1")!,
      codec.record("checkouts/c1")!,
      codec.hidden("Müller"),
    ];
    expect(findSealed(`Von ${all.join(", (")}).`).map((f) => f.sealed)).to.deep.equal(all);
    expect(findSealed(`Von ${all[0]}`)[0].index).to.equal(4);
    expect(findSealed(all.join("/")).map((f) => f.sealed)).to.deep.equal(all);
    expect(findSealed(`PLZ/${all[3]}`).map((f) => f.sealed)).to.deep.equal([all[3]]);
    expect(findSealed(`users/kurz x${all[0]} img/${all[0]} fonts/${"A".repeat(30)}`)).to.deep.equal(
      []
    );
  });
});
