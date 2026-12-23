// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  deleteUser,
  getAdditionalUserInfo,
  GoogleAuthProvider,
  reauthenticateWithPopup,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from "firebase/auth"
import {
  authErrorCode,
  GoogleAccountMismatchError,
  googleFor,
  isClosedWindow,
} from "@modules/lib/google-account"

export type SignInResult =
  | "signed-in"
  | "cancelled"
  /** No account of ours has this address. */
  | "unknown"
  /** One has, but Firebase won't add Google to it by itself. */
  | "not-linked"

/**
 * Signs in to an existing account. Not the `signInWithGoogle` of the auth
 * context: that one leads into a sign-up. For an address it doesn't know,
 * Firebase makes a sign-in record on the spot; it is removed right away, so
 * this app never leaves an account behind. Only that brand-new record: an
 * older one without a profile may be a sign-up somebody has yet to finish.
 */
export async function signInWithGoogle(auth: Auth): Promise<SignInResult> {
  const provider = new GoogleAuthProvider()
  // Otherwise Google takes the only account it knows without asking, and
  // somebody turned away could never choose another.
  provider.setCustomParameters({ prompt: "select_account" })
  try {
    const result = await signInWithPopup(auth, provider)
    if (!getAdditionalUserInfo(result)?.isNewUser) return "signed-in"
    try {
      await deleteUser(result.user)
    } finally {
      await signOut(auth)
    }
    return "unknown"
  } catch (err) {
    if (isClosedWindow(err)) return "cancelled"
    if (authErrorCode(err) === "auth/account-exists-with-different-credential") return "not-linked"
    throw err
  }
}

/**
 * Signs the same account in again, with Google. Not `signInWithGoogle`: that
 * would switch to whatever account is picked. "cancelled" when the person
 * closed the window.
 */
export async function confirmWithGoogle(user: User): Promise<"confirmed" | "cancelled"> {
  try {
    await reauthenticateWithPopup(user, googleFor(user))
    return "confirmed"
  } catch (err) {
    if (isClosedWindow(err)) return "cancelled"
    const otherAccount = [
      "auth/account-exists-with-different-credential",
      "auth/user-mismatch",
      "auth/user-not-found",
    ]
    if (!otherAccount.includes(authErrorCode(err) as string)) throw err
    throw new GoogleAccountMismatchError()
  }
}

/** Hands the browser back to the app that asked. */
export function leaveTo(url: string): void {
  window.location.assign(url)
}
