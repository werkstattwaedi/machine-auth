// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import { pageError } from "../capabilities";

/** The page asks for the sign-in right before approving. */
export const RECENT_SIGN_IN_MS = 5 * 60 * 1000;

/** Whether this very sign-in was by Google, and just now. */
export function isRecentGoogleSignIn(
  token: { auth_time?: number; firebase?: { sign_in_provider?: string } },
  nowMs = Date.now()
): boolean {
  return (
    token.firebase?.sign_in_provider === "google.com" &&
    typeof token.auth_time === "number" &&
    nowMs - token.auth_time * 1000 <= RECENT_SIGN_IN_MS
  );
}

/**
 * Approving needs more than the mailbox: a login code reaches whoever reads
 * the mail, and they could then link a Google account of their own. So the
 * sign-in must be Google's and its address the account's. That holds for an
 * address Google hosts; for others the mailbox is enough to open a Google
 * account with the same address (ADR-0055, open before production).
 * Returns that address.
 */
export async function requireRecentGoogleSignIn(
  request: CallableRequest<unknown>
): Promise<string> {
  const auth = request.auth;
  if (!auth || !isRecentGoogleSignIn(auth.token)) {
    throw pageError(
      "permission-denied",
      "Bitte melde dich nochmals mit Google an.",
      "google-sign-in-required"
    );
  }
  const [user, authUser] = await Promise.all([
    getFirestore().collection("users").doc(auth.uid).get(),
    getAuth().getUser(auth.uid),
  ]);
  const google = authUser.providerData.find((p) => p.providerId === "google.com");
  const googleEmail = google?.email?.trim().toLowerCase();
  if (!googleEmail || googleEmail !== user.get("email")) {
    throw pageError(
      "permission-denied",
      "Die Adresse deines Google-Kontos ist nicht die deines OWW-Kontos.",
      "google-email-mismatch"
    );
  }
  return googleEmail;
}
