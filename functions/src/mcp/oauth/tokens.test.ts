// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { successorOf, tokenHash, verifiesChallenge } from "./tokens";

describe("MCP tokens", () => {
  it("checks PKCE like the example in RFC 7636", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(verifiesChallenge(verifier, challenge)).to.equal(true);
    expect(verifiesChallenge(`${verifier}x`, challenge)).to.equal(false);
    // The "plain" method would accept this.
    expect(verifiesChallenge(challenge, challenge)).to.equal(false);
    expect(verifiesChallenge("short", challenge)).to.equal(false);
  });

  it("derives the next refresh token from token and salt together", () => {
    const next = successorOf("token", "salt");
    expect(successorOf("token", "salt")).to.equal(next);
    expect(successorOf("token", "other")).to.not.equal(next);
    expect(successorOf("other", "salt")).to.not.equal(next);
    expect(next).to.match(/^[A-Za-z0-9_-]{43}$/);
    expect(tokenHash(next)).to.match(/^[0-9a-f]{64}$/);
  });
});
