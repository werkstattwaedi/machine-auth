// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import type { Timestamp } from "firebase/firestore"
import { awaitingPaymentAmount } from "./awaiting-payment"

const attempts = {
  "1": { amount: 20, reference: "P-co-1" },
  "2": { amount: 32.5, reference: "P-co-2" },
}
const approval = { attempt: 2, reportedAt: {} as Timestamp }

describe("awaitingPaymentAmount (#812)", () => {
  it("is the approved attempt's amount", () => {
    expect(
      awaitingPaymentAmount({
        status: "awaiting_payment",
        terminalApproval: approval,
        terminalAttempts: attempts,
      }),
    ).toBe(32.5)
  })

  it("is null for any other checkout", () => {
    expect(
      awaitingPaymentAmount({ status: "open", terminalApproval: approval, terminalAttempts: attempts }),
    ).toBeNull()
    expect(awaitingPaymentAmount({ status: "awaiting_payment" })).toBeNull()
  })

  it("is what the approved online attempt priced (ADR-0056)", () => {
    const at = approval.reportedAt
    const attempt = (amount: number) => ({ amount, reference: "r", transactionId: 1, createdAt: at })
    expect(
      awaitingPaymentAmount({
        status: "awaiting_payment",
        webApproval: { attempt: 2, reportedAt: at },
        webAttempts: { "1": attempt(10), "2": attempt(25) },
      }),
    ).toBe(25)
  })
})
