// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { randomBytes } from "crypto";
import { HANDLE_KEY_BYTES, handleCodec } from "./handles";
import { checkPage } from "./pages";
import { visible } from "./render";

describe("MCP pages", () => {
  const session = async () => ({
    codec: await handleCodec(randomBytes(HANDLE_KEY_BYTES), "s1", "admin"),
  });

  it("limits how many records opening the text reads", async () => {
    const s = await session();
    const html = (n: number) =>
      Array.from({ length: n }, (_, i) => `<b>${s.codec.record(`users/u${i}`)}</b>`).join("");
    expect(() => checkPage({ title: "x", html: html(1000), data: {} }, s)).not.to.throw();
    expect(() => checkPage({ title: "x", html: html(1001), data: {} }, s)).to.throw(/at most 1000/);
  });

  it("drops invisible and direction-changing characters from the title only", async () => {
    expect(visible("a\u202eb\u200bc\u0000d\u2066e\nf\tg")).to.equal("abcde\nf\tg");
    const { page } = checkPage(
      { title: "\u202eOffen", html: "\u200bx", data: {} },
      await session()
    );
    expect(page).to.include({ title: "Offen", html: "\u200bx" });
  });
});
