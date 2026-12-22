// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { User } from "firebase/auth"

const { reauthenticate, link, unlink } = vi.hoisted(() => ({
  reauthenticate: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
}))
vi.mock("firebase/auth", () => ({
  GoogleAuthProvider: class {
    setCustomParameters() {}
  },
  reauthenticateWithPopup: reauthenticate,
  linkWithPopup: link,
  unlink,
}))

import { confirmWithGoogle, linkGoogle } from "./mcp-connect"

const failure = (code: string) => Object.assign(new Error(code), { code })
const google = (email: string) => [{ providerId: "google.com", email }]
const user = { email: "admin@example.ch", providerData: [] as unknown[] } as User

describe("confirmWithGoogle", () => {
  beforeEach(() => {
    // In a block: a returned function would be called as the cleanup.
    reauthenticate.mockReset()
  })

  it("confirms", async () => {
    reauthenticate.mockResolvedValue({})
    expect(await confirmWithGoogle(user)).toBe("confirmed")
  })

  it("treats a closed window as no answer", async () => {
    reauthenticate.mockRejectedValue(failure("auth/popup-closed-by-user"))
    expect(await confirmWithGoogle(user)).toBe("cancelled")
  })

  it("says which account to pick, without the address: the message is logged", async () => {
    reauthenticate.mockRejectedValue(failure("auth/user-mismatch"))
    await expect(confirmWithGoogle(user)).rejects.toMatchObject({
      code: "oww/google-account-mismatch",
      message: expect.not.stringContaining("@"),
    })
  })

  it("tells an account without Google apart from a wrong choice", async () => {
    reauthenticate.mockRejectedValue(failure("auth/account-exists-with-different-credential"))
    expect(await confirmWithGoogle(user)).toBe("not-linked")
    const linked = { ...user, providerData: google("admin@example.ch") } as User
    await expect(confirmWithGoogle(linked)).rejects.toMatchObject({
      code: "oww/google-account-mismatch",
    })
  })

  it("passes other failures on", async () => {
    reauthenticate.mockRejectedValue(failure("auth/popup-blocked"))
    await expect(confirmWithGoogle(user)).rejects.toMatchObject({ code: "auth/popup-blocked" })
  })
})

describe("linkGoogle", () => {
  beforeEach(() => {
    link.mockReset()
    unlink.mockReset()
  })

  it("links the account with the same address", async () => {
    link.mockResolvedValue({ user: { providerData: google("Admin@example.ch") } })
    expect(await linkGoogle(user)).toBe(true)
    expect(unlink).not.toHaveBeenCalled()
  })

  it("takes a Google account with another address off again", async () => {
    const linked = { providerData: google("other@example.ch") }
    link.mockResolvedValue({ user: linked })
    await expect(linkGoogle(user)).rejects.toMatchObject({ code: "oww/google-account-mismatch" })
    expect(unlink).toHaveBeenCalledWith(linked, "google.com")
  })

  it("tells a closed window, a taken account and other failures apart", async () => {
    link.mockRejectedValue(failure("auth/popup-closed-by-user"))
    expect(await linkGoogle(user)).toBe(false)
    link.mockRejectedValue(failure("auth/credential-already-in-use"))
    await expect(linkGoogle(user)).rejects.toMatchObject({ code: "oww/google-account-mismatch" })
    link.mockRejectedValue(failure("auth/popup-blocked"))
    await expect(linkGoogle(user)).rejects.toMatchObject({ code: "auth/popup-blocked" })
  })
})
