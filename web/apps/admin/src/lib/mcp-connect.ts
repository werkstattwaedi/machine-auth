// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  GoogleAuthProvider,
  linkWithPopup,
  reauthenticateWithPopup,
  unlink,
  type User,
} from "firebase/auth"

const GOOGLE = "google.com"

/**
 * Thrown with a message for the person; `useAsyncMutation` shows it as is.
 * It also logs it, so the address stays out: the page shows it anyway.
 */
class GoogleAccountMismatchError extends Error {
  readonly code = "oww/google-account-mismatch"
  constructor() {
    super("Wähle das Google-Konto mit der Adresse deines OWW-Kontos.")
  }
}

const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code
const isClosedWindow = (err: unknown) =>
  codeOf(err) === "auth/popup-closed-by-user" || codeOf(err) === "auth/cancelled-popup-request"

function googleFor(user: User): GoogleAuthProvider {
  const provider = new GoogleAuthProvider()
  if (user.email) provider.setCustomParameters({ login_hint: user.email })
  return provider
}

/**
 * Signs the same account in again, with Google. Not `signInWithGoogle`: that
 * would switch to whatever account is picked. "cancelled" when the person
 * closed the window, "not-linked" when this account has no Google sign-in
 * yet and Firebase won't add one by itself.
 */
export async function confirmWithGoogle(
  user: User,
): Promise<"confirmed" | "cancelled" | "not-linked"> {
  try {
    await reauthenticateWithPopup(user, googleFor(user))
    return "confirmed"
  } catch (err) {
    if (isClosedWindow(err)) return "cancelled"
    switch (codeOf(err)) {
      case "auth/account-exists-with-different-credential":
        // With Google linked already, it was another member's address.
        if (user.providerData.some((p) => p.providerId === GOOGLE)) break
        return "not-linked"
      case "auth/user-mismatch":
      case "auth/user-not-found":
        break
      default:
        throw err
    }
    throw new GoogleAccountMismatchError()
  }
}

/**
 * Links Google to the account. A Google account with another address is
 * unlinked again: it could sign in from then on, but never approve. False
 * when the person closed the window.
 */
export async function linkGoogle(user: User): Promise<boolean> {
  try {
    const { user: linked } = await linkWithPopup(user, googleFor(user))
    const google = linked.providerData.find((p) => p.providerId === GOOGLE)
    if (google?.email?.toLowerCase() === user.email?.toLowerCase()) return true
    await unlink(linked, GOOGLE)
  } catch (err) {
    if (isClosedWindow(err)) return false
    // That Google account, or its address, belongs to another member.
    const taken = ["auth/credential-already-in-use", "auth/email-already-in-use"]
    if (!taken.includes(codeOf(err) as string)) throw err
  }
  throw new GoogleAccountMismatchError()
}

/** Hands the browser back to the app that asked. */
export function leaveTo(url: string): void {
  window.location.assign(url)
}
