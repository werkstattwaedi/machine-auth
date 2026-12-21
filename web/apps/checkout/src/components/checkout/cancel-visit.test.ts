// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  asCancelRefusal,
  cancelVisitDescription,
  CancelVisitRefusedError,
} from "./cancel-visit"

describe("cancelVisitDescription", () => {
  const now = new Date("2026-07-15T12:00:00Z")

  it("names today's visit by its Zurich start time", () => {
    const text = cancelVisitDescription(new Date("2026-07-15T07:05:00Z"), now)
    expect(text).toContain("heute 09:05")
  })

  it("does not call a visit from an earlier day today's", () => {
    const text = cancelVisitDescription(new Date("2026-07-13T07:05:00Z"), now)
    expect(text).toContain("13.07.2026")
    expect(text).not.toContain("heute")
  })

  it("does without a start time", () => {
    expect(cancelVisitDescription(null, now)).not.toContain("heute")
  })
})

describe("asCancelRefusal", () => {
  it("leaves an unknown reason to the generic message", () => {
    const err = Object.assign(new Error("x"), { details: { reason: "toString" } })
    expect(asCancelRefusal(err)).toBe(err)
    expect(asCancelRefusal(null)).toBe(null)
  })

  it("translates a known one", () => {
    const err = Object.assign(new Error("x"), { details: { reason: "not-open" } })
    expect(asCancelRefusal(err)).toBeInstanceOf(CancelVisitRefusedError)
  })
})
