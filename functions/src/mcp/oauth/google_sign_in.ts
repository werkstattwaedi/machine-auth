// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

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
 * Approving needs a sign-in from just now, so an open tab is not enough. That
 * the Google account is the right one was checked by `requirePageAccount`.
 */
export function requireRecentGoogleSignIn(request: CallableRequest<unknown>): void {
  if (!request.auth || !isRecentGoogleSignIn(request.auth.token)) {
    throw pageError(
      "permission-denied",
      "Bitte melde dich nochmals mit Google an.",
      "google-sign-in-required"
    );
  }
}
