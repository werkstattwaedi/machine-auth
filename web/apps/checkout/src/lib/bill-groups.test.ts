// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { groupBills, type BillRow } from "./bill-groups"

const bill = (id: string, over: object = {}) =>
  ({ id, amount: 10, checkouts: [], paymentMethod: "rechnung", ...over }) as unknown as BillRow
const beleg = (id: string, into: string | null, over: object = {}) =>
  bill(id, { paymentMethod: "monthly", aggregatedIntoBillRef: into && { id: into }, ...over })
const shape = (bills: BillRow[]) => {
  const { upcoming, groups } = groupBills(bills)
  return {
    upcoming: upcoming.map((b) => b.id),
    groups: groups.map((g) => [g.bill.id, g.belege.map((b) => b.id)]),
  }
}

describe("groupBills", () => {
  it("puts a corrected Sammelrechnung's Belege where they point", () => {
    expect(
      shape([
        bill("revision"),
        beleg("replacement", "revision"),
        bill("old", { cancelledAt: new Date() }),
        beleg("kept", "revision"),
        beleg("cancelled", "old", { cancelledAt: new Date() }),
      ]),
    ).toEqual({
      upcoming: [],
      groups: [
        ["revision", ["replacement", "kept"]],
        ["old", ["cancelled"]],
      ],
    })
  })

  it("keeps a cancelled, never collected Beleg out of the next Sammelrechnung", () => {
    expect(shape([beleg("a", null), beleg("b", null, { cancelledAt: new Date() })])).toEqual({
      upcoming: ["a"],
      groups: [["b", []]],
    })
  })

  it("lists a Beleg whose Sammelrechnung is missing", () => {
    expect(shape([beleg("a", "gone")])).toEqual({ upcoming: [], groups: [["a", []]] })
  })
})
