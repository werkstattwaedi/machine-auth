// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { User } from "firebase/auth"

const reauthenticate = vi.hoisted(() => vi.fn())
vi.mock("firebase/auth", () => ({
  GoogleAuthProvider: class {
    setCustomParameters() {}
  },
  reauthenticateWithPopup: reauthenticate,
}))

import { confirmWithGoogle } from "./mcp-connect"

const failure = (code: string) => Object.assign(new Error(code), { code })
const user = { email: "admin@example.ch" } as User

describe("confirmWithGoogle", () => {
  beforeEach(() => {
    // In a block: a returned function would be called as the cleanup.
    reauthenticate.mockReset()
  })

  it("confirms", async () => {
    reauthenticate.mockResolvedValue({})
    expect(await confirmWithGoogle(user)).toBe(true)
  })

  it("treats a closed window as no answer", async () => {
    reauthenticate.mockRejectedValue(failure("auth/popup-closed-by-user"))
    expect(await confirmWithGoogle(user)).toBe(false)
  })

  it("names the address when another Google account was picked", async () => {
    reauthenticate.mockRejectedValue(failure("auth/user-mismatch"))
    await expect(confirmWithGoogle(user)).rejects.toMatchObject({
      code: "oww/google-account-mismatch",
      message: expect.stringContaining("admin@example.ch"),
    })
  })

  it("passes other failures on", async () => {
    reauthenticate.mockRejectedValue(failure("auth/popup-blocked"))
    await expect(confirmWithGoogle(user)).rejects.toMatchObject({ code: "auth/popup-blocked" })
  })
})
