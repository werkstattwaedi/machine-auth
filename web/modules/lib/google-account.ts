// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Google as a way to sign in to an account that exists already. */

import { GoogleAuthProvider, linkWithPopup, unlink, type User } from "firebase/auth"

export const GOOGLE_PROVIDER = "google.com"

/**
 * Thrown with a message for the person; `useAsyncMutation` shows it as is.
 * It also logs it, so the address stays out: the page shows it anyway.
 */
export class GoogleAccountMismatchError extends Error {
  readonly code = "oww/google-account-mismatch"
  constructor() {
    super("Wähle das Google-Konto mit der Adresse deines OWW-Kontos.")
  }
}

export const authErrorCode = (err: unknown) => (err as { code?: unknown } | null)?.code

export const isClosedWindow = (err: unknown) =>
  authErrorCode(err) === "auth/popup-closed-by-user" ||
  authErrorCode(err) === "auth/cancelled-popup-request"

export function googleFor(user: User): GoogleAuthProvider {
  const provider = new GoogleAuthProvider()
  if (user.email) provider.setCustomParameters({ login_hint: user.email })
  return provider
}

/**
 * Links Google to the account. A Google account with another address is
 * unlinked, whether linked long ago or just now: the MCP app never accepts it
 * (ADR-0055), and with one linked the right one can't be. False when the
 * person closed the window.
 */
export async function linkSameGoogleAddress(user: User): Promise<boolean> {
  const googleOf = (u: User) => u.providerData.find((p) => p.providerId === GOOGLE_PROVIDER)
  const isSameAddress = (u: User) =>
    googleOf(u)?.email?.toLowerCase() === user.email?.toLowerCase()
  if (googleOf(user)) {
    if (isSameAddress(user)) return true
    await unlink(user, GOOGLE_PROVIDER)
  }
  try {
    const { user: linked } = await linkWithPopup(user, googleFor(user))
    if (isSameAddress(linked)) return true
    await unlink(linked, GOOGLE_PROVIDER)
  } catch (err) {
    if (isClosedWindow(err)) return false
    // That Google account, or its address, belongs to another member.
    const taken = ["auth/credential-already-in-use", "auth/email-already-in-use"]
    if (!taken.includes(authErrorCode(err) as string)) throw err
  }
  throw new GoogleAccountMismatchError()
}
