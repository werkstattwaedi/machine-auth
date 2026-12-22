// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { GoogleAuthProvider, reauthenticateWithPopup, type User } from "firebase/auth"

/** Thrown with a message for the person; `useAsyncMutation` shows it as is. */
class GoogleAccountMismatchError extends Error {
  readonly code = "oww/google-account-mismatch"
}

/**
 * Signs the same account in again, with Google. Not `signInWithGoogle`: that
 * would switch to whatever account is picked, and not a link either, which
 * would tie a wrong Google account to this one for good. False when the
 * person closed the window.
 */
export async function confirmWithGoogle(user: User): Promise<boolean> {
  const provider = new GoogleAuthProvider()
  if (user.email) provider.setCustomParameters({ login_hint: user.email })
  try {
    await reauthenticateWithPopup(user, provider)
    return true
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
      return false
    }
    if (code === "auth/user-mismatch" || code === "auth/user-not-found") {
      throw new GoogleAccountMismatchError(
        `Wähle das Google-Konto mit der Adresse ${user.email ?? "deines Kontos"}.`,
      )
    }
    throw err
  }
}

/** Hands the browser back to the app that asked. */
export function leaveTo(url: string): void {
  window.location.assign(url)
}
