// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, it, expect } from "vitest"
import { billStatus, OVERDUE_AFTER_DAYS } from "./bill-status"

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse("2026-07-05T12:00:00Z")

/** The part of a Firestore timestamp the rule reads. */
const at = (ms: number) => ({ toMillis: () => ms })

function bill(overrides: {
  createdDaysAgo?: number
  paidDaysAgo?: number | null
  kind?: "invoice" | "beleg"
  cancelled?: boolean
}) {
  return {
    created: at(NOW - (overrides.createdDaysAgo ?? 0) * DAY),
    paidAt:
      overrides.paidDaysAgo != null
        ? at(NOW - overrides.paidDaysAgo * DAY)
        : null,
    kind: overrides.kind,
    cancelledAt: overrides.cancelled ? at(NOW - DAY) : null,
  }
}

describe("billStatus", () => {
  it("counts only a Beleg for the Sammelrechnung as beleg (ADR-0052)", () => {
    const fresh = bill({ createdDaysAgo: 5 })
    expect(billStatus({ ...fresh, paymentMethod: "monthly" as const }, NOW)).toBe("beleg")
    // A TWINT Beleg is paid by booking the RaiseNow export, like any bill.
    expect(billStatus({ ...fresh, paymentMethod: "raisenow" as const }, NOW)).toBe("open")
  })

  it("is open while within the payment window", () => {
    expect(billStatus(bill({ createdDaysAgo: 5 }), NOW)).toBe("open")
    expect(
      billStatus(bill({ createdDaysAgo: OVERDUE_AFTER_DAYS }), NOW),
    ).toBe("open")
  })

  it("turns overdue after the payment window", () => {
    expect(
      billStatus(bill({ createdDaysAgo: OVERDUE_AFTER_DAYS + 1 }), NOW),
    ).toBe("overdue")
  })

  it("is paid as soon as paidAt is set, regardless of age", () => {
    expect(
      billStatus(bill({ createdDaysAgo: 90, paidDaysAgo: 1 }), NOW),
    ).toBe("paid")
  })

  it("a cancelled bill is 'cancelled' regardless of age, kind or payment (ADR-0042)", () => {
    expect(billStatus(bill({ createdDaysAgo: 60, cancelled: true }), NOW)).toBe("cancelled")
    expect(billStatus(bill({ kind: "beleg", cancelled: true }), NOW)).toBe("cancelled")
    expect(billStatus(bill({ paidDaysAgo: 1, cancelled: true }), NOW)).toBe("cancelled")
  })

  it("Belege are never payable on their own", () => {

    expect(
      billStatus(bill({ createdDaysAgo: 90, kind: "beleg" }), NOW),
    ).toBe("beleg")
  })
})
