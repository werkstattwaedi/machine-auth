// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { randomBytes } from "crypto";
import { HANDLE_KEY_BYTES, findHandles, handleCodec } from "./handles";

const KEY = randomBytes(HANDLE_KEY_BYTES);
const UID = "abcdefghijABCDEFGHIJ12345678";

describe("MCP handles", () => {
  it("gives a record the same handle every time, and opens it again", async () => {
    const codec = await handleCodec(KEY, "s1", "admin");
    const handle = codec.record(`users/${UID}`)!;
    expect(handle).to.match(/^person_[A-Za-z0-9_-]+$/);
    expect(handle.length).to.be.lessThan(70);
    expect(handle).not.to.contain(UID);
    expect(codec.record(`users/${UID}`)).to.equal(handle);
    expect((await handleCodec(KEY, "s1", "admin")).record(`users/${UID}`)).to.equal(handle);
    expect(codec.open(handle)).to.deep.equal({ type: "person", path: `users/${UID}` });
  });

  it("keeps the way to a line of a visit and to a hidden field", async () => {
    const codec = await handleCodec(KEY, "s1", "admin");
    const line = codec.record("checkouts/c1/items/i1")!;
    expect(codec.open(line)).to.deep.equal({ type: "visititem", path: "checkouts/c1/items/i1" });
    const hidden = codec.value("checkouts/c1", ["persons", "0", "a.b"]);
    expect(codec.open(hidden)).to.deep.equal({
      type: "value",
      path: "checkouts/c1",
      field: ["persons", "0", "a.b"],
    });
  });

  it("refuses another session, another owner and another key", async () => {
    const handle = (await handleCodec(KEY, "s1", "admin")).record("bills/b1")!;
    expect((await handleCodec(KEY, "s2", "admin")).open(handle)).to.equal(null);
    expect((await handleCodec(KEY, "s1", "other")).open(handle)).to.equal(null);
    expect((await handleCodec(randomBytes(HANDLE_KEY_BYTES), "s1", "admin")).open(handle)).to.equal(
      null
    );
  });

  it("refuses a changed handle, whatever was changed", async () => {
    const codec = await handleCodec(KEY, "s1", "admin");
    const handle = codec.record("bills/b1")!;
    const start = "bill_".length;
    for (let i = start; i < handle.length; i++) {
      const other = handle[i] === "A" ? "B" : "A";
      expect(codec.open(handle.slice(0, i) + other + handle.slice(i + 1)), `at ${i}`).to.equal(
        null
      );
    }
    // The type is part of what is sealed.
    expect(codec.open(handle.replace("bill_", "person_"))).to.equal(null);
    expect(codec.open(handle.replace("bill_", "value_"))).to.equal(null);
    for (const bad of ["", "bill_", "bill_x", "Erika Muster", `${handle}A`, ` ${handle}`]) {
      expect(codec.open(bad), bad).to.equal(null);
    }
  });

  it("has no handle for a document that cannot be queried", async () => {
    const codec = await handleCodec(KEY, "s1", "admin");
    for (const path of [
      "tokens/04a1",
      "authentications/x",
      "audit_log/x",
      "users/u/savedPersons/p",
    ]) {
      expect(codec.record(path), path).to.equal(null);
    }
  });

  it("finds handles inside a text", async () => {
    const codec = await handleCodec(KEY, "s1", "admin");
    const [a, b] = [codec.record("users/u1")!, codec.record("bills/b1")!];
    expect(findHandles(`Von ${a}, (${b}).`)).to.deep.equal([
      { handle: a, index: 4 },
      { handle: b, index: 4 + a.length + 3 },
    ]);
    expect(findHandles("person_kurz und xperson")).to.deep.equal([]);
  });
});
