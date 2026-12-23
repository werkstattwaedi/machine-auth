// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Auth, User } from "firebase/auth"

const sdk = vi.hoisted(() => ({
  signInWithPopup: vi.fn(),
  getAdditionalUserInfo: vi.fn(),
  deleteUser: vi.fn(),
  signOut: vi.fn(),
  reauthenticateWithPopup: vi.fn(),
}))
vi.mock("firebase/auth", () => ({
  GoogleAuthProvider: class {
    setCustomParameters() {}
  },
  ...sdk,
}))

import { confirmWithGoogle, signInWithGoogle } from "./google"

const failure = (code: string) => Object.assign(new Error(code), { code })
const auth = {} as Auth
const user = { email: "admin@example.ch" } as User

beforeEach(() => {
  for (const fn of Object.values(sdk)) fn.mockReset()
  sdk.signInWithPopup.mockResolvedValue({ user })
})

describe("signInWithGoogle", () => {
  it("keeps the session of an account that existed", async () => {
    sdk.getAdditionalUserInfo.mockReturnValue({ isNewUser: false })
    expect(await signInWithGoogle(auth)).toBe("signed-in")
    expect(sdk.deleteUser).not.toHaveBeenCalled()
    expect(sdk.signOut).not.toHaveBeenCalled()
  })

  it("removes the record Firebase made for an unknown address", async () => {
    sdk.getAdditionalUserInfo.mockReturnValue({ isNewUser: true })
    expect(await signInWithGoogle(auth)).toBe("unknown")
    expect(sdk.deleteUser).toHaveBeenCalledWith(user)
    expect(sdk.signOut).toHaveBeenCalled()
  })

  it("does not stay signed in when removing it fails", async () => {
    sdk.getAdditionalUserInfo.mockReturnValue({ isNewUser: true })
    sdk.deleteUser.mockRejectedValue(failure("auth/network-request-failed"))
    await expect(signInWithGoogle(auth)).rejects.toThrow()
    expect(sdk.signOut).toHaveBeenCalled()
  })

  it.each([
    ["auth/popup-closed-by-user", "cancelled"],
    ["auth/account-exists-with-different-credential", "not-linked"],
  ])("answers %s with %s", async (code, result) => {
    sdk.signInWithPopup.mockRejectedValue(failure(code))
    expect(await signInWithGoogle(auth)).toBe(result)
  })
})

describe("confirmWithGoogle", () => {
  it("confirms, and treats a closed window as no answer", async () => {
    sdk.reauthenticateWithPopup.mockResolvedValue({})
    expect(await confirmWithGoogle(user)).toBe("confirmed")
    sdk.reauthenticateWithPopup.mockRejectedValue(failure("auth/popup-closed-by-user"))
    expect(await confirmWithGoogle(user)).toBe("cancelled")
  })

  it("says which account to pick, without the address: the message is logged", async () => {
    sdk.reauthenticateWithPopup.mockRejectedValue(failure("auth/user-mismatch"))
    await expect(confirmWithGoogle(user)).rejects.toMatchObject({
      code: "oww/google-account-mismatch",
      message: expect.not.stringContaining("@"),
    })
  })

  it("passes other failures on", async () => {
    sdk.reauthenticateWithPopup.mockRejectedValue(failure("auth/popup-blocked"))
    await expect(confirmWithGoogle(user)).rejects.toMatchObject({ code: "auth/popup-blocked" })
  })
})
