// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { User } from "firebase/auth"

const { link, unlink } = vi.hoisted(() => ({ link: vi.fn(), unlink: vi.fn() }))
vi.mock("firebase/auth", () => ({
  GoogleAuthProvider: class {
    setCustomParameters() {}
  },
  linkWithPopup: link,
  unlink,
}))

import { linkSameGoogleAddress } from "./google-account"

const failure = (code: string) => Object.assign(new Error(code), { code })
const google = (email: string) => [{ providerId: "google.com", email }]
const user = { email: "admin@example.ch", providerData: [] as unknown[] } as User

describe("linkSameGoogleAddress", () => {
  beforeEach(() => {
    link.mockReset()
    unlink.mockReset()
  })

  it("links the account with the same address", async () => {
    link.mockResolvedValue({ user: { providerData: google("Admin@example.ch") } })
    expect(await linkSameGoogleAddress(user)).toBe(true)
    expect(unlink).not.toHaveBeenCalled()
  })

  it("takes a Google account with another address off again", async () => {
    const linked = { providerData: google("other@example.ch") }
    link.mockResolvedValue({ user: linked })
    await expect(linkSameGoogleAddress(user)).rejects.toMatchObject({
      code: "oww/google-account-mismatch",
      // The message is logged.
      message: expect.not.stringContaining("@"),
    })
    expect(unlink).toHaveBeenCalledWith(linked, "google.com")
  })

  it("tells a closed window, a taken account and other failures apart", async () => {
    link.mockRejectedValue(failure("auth/popup-closed-by-user"))
    expect(await linkSameGoogleAddress(user)).toBe(false)
    link.mockRejectedValue(failure("auth/credential-already-in-use"))
    await expect(linkSameGoogleAddress(user)).rejects.toMatchObject({
      code: "oww/google-account-mismatch",
    })
    link.mockRejectedValue(failure("auth/popup-blocked"))
    await expect(linkSameGoogleAddress(user)).rejects.toMatchObject({ code: "auth/popup-blocked" })
  })
})
