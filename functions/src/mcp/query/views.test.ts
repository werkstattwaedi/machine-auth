// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { randomBytes } from "crypto";
import { HANDLE_KEY_BYTES, handleCodec } from "./handles";
import type { QuerySession } from "./sessions";
import { checkView, visible, type StoredBlock } from "./views";

describe("MCP views", () => {
  const key = randomBytes(HANDLE_KEY_BYTES);
  const session = async (id: string) =>
    ({ codec: await handleCodec(key, id, "admin") }) as unknown as QuerySession;
  const table = (rows: string[][]): StoredBlock => ({
    kind: "table",
    columns: [{ label: "Wer" }, { label: "Betrag", align: "right" }],
    rows,
  });

  it("takes handles of its session only", async () => {
    const [mine, other] = [await session("s1"), await session("s2")];
    const own = mine.codec.record("users/u1")!;
    const view = { title: "Offen", blocks: [table([[own, "12.00"]])] };
    expect(checkView(view, mine)).to.deep.equal(view);
    expect(() => checkView(view, other)).to.throw(/did not issue/);
    expect(() =>
      checkView({ title: "x", blocks: [{ kind: "paragraph", text: `${own}x` }] }, mine)
    ).to.throw(/did not issue/);
  });

  it("wants one cell per column", async () => {
    const s = await session("s1");
    expect(() => checkView({ title: "x", blocks: [table([["a"]])] }, s)).to.throw(/one cell/);
  });

  it("limits how many records opening it reads", async () => {
    const s = await session("s1");
    const rows = Array.from({ length: 1001 }, (_, i) => [s.codec.record(`users/u${i}`)!, ""]);
    expect(() => checkView({ title: "x", blocks: [table(rows)] }, s)).to.throw(/at most 1000/);
  });

  it("drops invisible and direction-changing characters", async () => {
    expect(visible("a\u202eb\u200bc\u0000d\u2066e\nf\tg")).to.equal("abcde\nf\tg");
    const s = await session("s1");
    const { title } = checkView({ title: "\u202eOffen", blocks: [] }, s);
    expect(title).to.equal("Offen");
  });
});
