// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Functions } from "firebase/functions"

const calls: { method: string; data: unknown }[] = []
let rejected: string[] = []
vi.mock("@modules/lib/rpc", () => ({
  rpcCallable: (_f: unknown, _group: string, method: string) => async (data: unknown) => {
    calls.push({ method, data })
    return { data: { paid: 1, alreadyPaid: [], rejected } }
  },
}))

const { bookStatement } = await import("./book-bills")
const bills = [{ billId: "b1", paidVia: "ebanking" as const }]
const book = (b: typeof bills, end: number | null) => bookStatement({} as Functions, b, end)

describe("bookStatement", () => {
  beforeEach(() => {
    calls.length = 0
    rejected = []
  })

  it("stores the statement's end once its payments are booked", async () => {
    await book(bills, 123)
    expect(calls.map((c) => c.method)).toEqual([
      "adminMarkBillsPaid",
      "adminRecordStatementImport",
    ])
    expect(calls[1].data).toEqual({ untilMs: 123 })
  })

  it("stores it for a statement without a match too", async () => {
    await book([], 123)
    expect(calls.map((c) => c.method)).toEqual(["adminRecordStatementImport"])
  })

  it("doesn't when a payment couldn't be booked, or the upload has no end", async () => {
    rejected = ["b1"]
    await book(bills, 123)
    rejected = []
    await book(bills, null)
    expect(calls.map((c) => c.method)).toEqual(["adminMarkBillsPaid", "adminMarkBillsPaid"])
  })
})
