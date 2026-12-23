// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { isRecentGoogleSignIn, RECENT_SIGN_IN_MS } from "./google_sign_in";

describe("isRecentGoogleSignIn", () => {
  const now = 1_800_000_000_000;
  const google = { sign_in_provider: "google.com" };
  const at = (ageMs: number) => (now - ageMs) / 1000;

  it("accepts only Google, and only a sign-in from just now", () => {
    expect(isRecentGoogleSignIn({ auth_time: at(0), firebase: google }, now)).to.equal(true);
    expect(
      isRecentGoogleSignIn({ auth_time: at(RECENT_SIGN_IN_MS + 1000), firebase: google }, now)
    ).to.equal(false);
    // A login code signs in with a custom token.
    for (const provider of ["custom", "phone", "password", undefined]) {
      const token = { auth_time: at(0), firebase: { sign_in_provider: provider } };
      expect(isRecentGoogleSignIn(token, now), provider).to.equal(false);
    }
    expect(isRecentGoogleSignIn({ firebase: google }, now)).to.equal(false);
    expect(isRecentGoogleSignIn({}, now)).to.equal(false);
  });
});
