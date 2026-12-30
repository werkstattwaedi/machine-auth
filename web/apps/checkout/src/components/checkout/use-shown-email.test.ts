// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"

type Session = {
  sessionKind: "tag" | "real" | "anonymous" | null
  isKioskElevated: boolean
}
let session: Session
vi.mock("@modules/lib/auth", () => ({ useAuth: () => session }))

import { useShownEmail } from "./use-shown-email"

const EMAIL = "max@test.com"
const MASKED = "ma•••@te•••.com"

function setup(initial: Session) {
  session = initial
  const { result, rerender } = renderHook(() => useShownEmail())
  return {
    shown: () => result.current(EMAIL),
    become: (next: Session) => {
      session = next
      rerender()
    },
  }
}

const badge: Session = { sessionKind: "tag", isKioskElevated: false }
const elevated: Session = { sessionKind: "tag", isKioskElevated: true }
const guest: Session = { sessionKind: "anonymous", isKioskElevated: false }
const signedOut: Session = { sessionKind: null, isKioskElevated: false }

describe("useShownEmail", () => {
  beforeEach(() => {
    session = signedOut
  })

  it("masks for a badge session until it is elevated", () => {
    const { shown, become } = setup(badge)
    expect(shown()).toBe(MASKED)
    become(elevated)
    expect(shown()).toBe(EMAIL)
    become(badge)
    expect(shown()).toBe(MASKED)
  })

  // "Fertig" signs out first and reloads a moment later: the confirmation
  // is still on the screen in between.
  it("keeps the address masked once the badge session is signed out", () => {
    const { shown, become } = setup(badge)
    become(signedOut)
    expect(shown()).toBe(MASKED)
  })

  it("doesn't change a guest's address on the sign-out either", () => {
    const { shown, become } = setup(guest)
    expect(shown()).toBe(EMAIL)
    become(signedOut)
    expect(shown()).toBe(EMAIL)
  })

  it("shows a guest's own address after a badge session", () => {
    const { shown, become } = setup(badge)
    become(signedOut)
    become(guest)
    expect(shown()).toBe(EMAIL)
  })
})
