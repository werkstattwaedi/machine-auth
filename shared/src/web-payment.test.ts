// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { formatTerminalReference, parseTerminalReference } from "./terminal-payment"
import {
  billOnlinePayability,
  lastOpenedWebAttempt,
  billPaymentReturnPath,
  formatWebPaymentReference,
  parseWebPaymentReference,
  type OnlinePayableBillFields,
} from "./web-payment"

const ID = "a1B2c3D4e5F6g7H8i9J0"

describe("web payment reference", () => {
  it("round-trips a visit and a bill", () => {
    const visit = { env: "P" as const, target: "visit" as const, id: ID, attempt: 2 }
    const bill = { env: "S" as const, target: "bill" as const, id: ID, attempt: 10 }
    expect(formatWebPaymentReference(visit)).toBe(`P-web-${ID}-2`)
    expect(formatWebPaymentReference(bill)).toBe(`S-bill-${ID}-10`)
    expect(parseWebPaymentReference(`P-web-${ID}-2`)).toEqual(visit)
    expect(parseWebPaymentReference(`S-bill-${ID}-10`)).toEqual(bill)
  })

  it("never mixes with a terminal reference", () => {
    for (const target of ["visit", "bill"] as const) {
      // An id that looks like the other kind's segment is the worst case.
      for (const id of [ID, "web", "bill", "1"]) {
        const value = formatWebPaymentReference({ env: "P", target, id, attempt: 1 })
        expect(parseTerminalReference(value)).toBeNull()
      }
    }
    for (const checkoutId of [ID, "web", "bill"]) {
      const value = formatTerminalReference({ env: "P", checkoutId, attempt: 1 })
      expect(parseWebPaymentReference(value)).toBeNull()
    }
  })

  it("rejects what isn't ours", () => {
    for (const value of [
      null,
      "",
      "000000001",
      `X-web-${ID}-1`,
      `P-card-${ID}-1`,
      `P-web-${ID}-0`,
      `P-web-${ID}`,
      "P-web-a_b-1",
    ]) {
      expect(parseWebPaymentReference(value), String(value)).toBeNull()
    }
  })

  it("refuses to build one that wouldn't parse", () => {
    const ref = { env: "P" as const, target: "bill" as const, id: ID, attempt: 1 }
    expect(() => formatWebPaymentReference({ ...ref, id: "a/b" })).toThrow()
    expect(() => formatWebPaymentReference({ ...ref, id: "" })).toThrow()
    expect(() => formatWebPaymentReference({ ...ref, attempt: 0 })).toThrow()
    expect(() => formatWebPaymentReference({ ...ref, attempt: 1.5 })).toThrow()
  })

  it("fits Wallee's 100 characters", () => {
    const longest = formatWebPaymentReference({
      env: "P",
      target: "bill",
      id: "x".repeat(40),
      attempt: 999_999,
    })
    expect(longest.length).toBeLessThanOrEqual(100)
  })
})

describe("billPaymentReturnPath", () => {
  it("escapes the id", () => {
    expect(billPaymentReturnPath("a&b")).toBe("/account/bills?paid=a%26b")
  })
})

describe("lastOpenedWebAttempt", () => {
  const at = (ms: number) => ({ toMillis: () => ms })

  it("is the newest one, unless the person went back to an earlier one", () => {
    expect(lastOpenedWebAttempt(undefined)).toBeUndefined()
    const attempts = {
      "2": { createdAt: at(2) },
      "9": { createdAt: at(9) },
      "10": { createdAt: at(9) },
    }
    expect(lastOpenedWebAttempt(attempts)?.[0]).toBe("10")
    expect(
      lastOpenedWebAttempt({ ...attempts, "2": { createdAt: at(2), openedAt: at(11) } })?.[0]
    ).toBe("2")
  })
})

describe("billOnlinePayability", () => {
  const UNTIL = Date.UTC(2026, 11, 10)
  const at = (ms: number) => ({ toMillis: () => ms })
  const open: OnlinePayableBillFields = {
    amount: 42.5,
    created: at(UNTIL - 1),
    paymentMethod: "rechnung",
    document: "rechnung",
    paidAt: null,
    cancelledAt: null,
  }

  it("lets an open bill the import has covered be paid", () => {
    expect(billOnlinePayability(open, UNTIL)).toBe("payable")
    expect(billOnlinePayability({ ...open, document: "sammelrechnung" }, UNTIL)).toBe("payable")
  })

  it("holds back a RaiseNow bill: a bank statement doesn't show its payment", () => {
    for (const document of ["beleg", "quittung"] as const) {
      const raisenow = { ...open, paymentMethod: "raisenow" as const, document }
      expect(billOnlinePayability(raisenow, UNTIL)).toBe("twint-not-reconciled")
      // What the migration after the last RaiseNow import makes of it.
      expect(billOnlinePayability({ ...raisenow, paymentMethod: "rechnung" }, UNTIL)).toBe("payable")
    }
  })

  it("doesn't guess the method of a bill from before ADR-0052", () => {
    const { paymentMethod: _m, document: _d, ...legacy } = open
    expect(billOnlinePayability({ ...legacy, kind: "invoice" }, UNTIL)).toBe(
      "twint-not-reconciled"
    )
    expect(billOnlinePayability({ ...legacy, kind: "beleg" }, UNTIL)).toBe("not-due")
  })

  it("holds back a bill the import hasn't covered", () => {
    expect(billOnlinePayability({ ...open, created: at(UNTIL) }, UNTIL)).toBe("not-reconciled")
    expect(billOnlinePayability(open, null)).toBe("not-reconciled")
    expect(billOnlinePayability({ ...open, created: null }, UNTIL)).toBe("not-reconciled")
  })

  it("has nothing to charge on a paid, cancelled, collected or free bill", () => {
    const collected = { ...open, paymentMethod: "monthly" as const, document: "beleg" as const }
    for (const bill of [
      { ...open, paidAt: at(1) },
      { ...open, cancelledAt: at(1) },
      collected,
      { ...collected, aggregatedIntoBillRef: {} },
      { ...open, amount: 0 },
    ]) {
      expect(billOnlinePayability(bill, UNTIL)).toBe("not-due")
      // Never "come back later": there is nothing to wait for.
      expect(billOnlinePayability(bill, null)).toBe("not-due")
    }
  })
})
