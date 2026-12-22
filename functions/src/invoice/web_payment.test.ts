// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { Timestamp } from "firebase-admin/firestore";
import type { WalleeConfig, WalleeTransaction } from "../payments/wallee";
import { isWalleeFakeActive } from "../payments/wallee_fake";
import { resumableTransaction } from "./web_payment";
import { classifyWebTransaction, type AskedAttempts, type WebAttemptState } from "./web_settlement";

const PROD: WalleeConfig = { spaceId: 100, userId: 200, terminalId: null, referenceEnv: "P" };
const STAGING: WalleeConfig = { ...PROD, referenceEnv: "S" };

const paid = (extra: Partial<WalleeTransaction> = {}): WalleeTransaction => ({
  id: 1,
  state: "FULFILL",
  authorizationAmount: 25,
  currency: "CHF",
  authorizedOn: new Date(),
  merchantReference: "P-web-co1-1",
  userInterfaceType: "PAYMENT_PAGE",
  terminalId: null,
  authorizationEnvironment: "PRODUCTION",
  paymentBrand: "TWINT",
  ...extra,
});

describe("classifyWebTransaction", () => {
  it("lets a captured payment of ours through, for a visit or a bill", () => {
    expect(classifyWebTransaction(paid(), PROD)).to.include({ target: "visit", id: "co1" });
    expect(
      classifyWebTransaction(paid({ state: "COMPLETED", merchantReference: "P-bill-b1-2" }), PROD),
    ).to.include({ target: "bill", id: "b1", attempt: 2 });
  });

  it("ignores what isn't captured, and references of the terminal", () => {
    for (const state of ["PENDING", "PROCESSING", "AUTHORIZED", "FAILED", "VOIDED", "DECLINE"]) {
      expect(classifyWebTransaction(paid({ state }), PROD), state).to.equal("ignored");
    }
    expect(classifyWebTransaction(paid({ merchantReference: "P-co1-1" }), PROD)).to.equal("ignored");
  });

  it("refuses simulated money in production, also when Wallee doesn't say", () => {
    for (const authorizationEnvironment of ["TEST", null, "SOMETHING_NEW"]) {
      expect(classifyWebTransaction(paid({ authorizationEnvironment }), PROD)).to.equal("test-payment");
    }
  });

  it("takes simulated money everywhere else", () => {
    const t = paid({ merchantReference: "S-web-co1-1", authorizationEnvironment: "TEST" });
    expect(classifyWebTransaction(t, STAGING)).to.include({ env: "S", id: "co1" });
    expect(classifyWebTransaction(t, PROD)).to.equal("other-environment");
  });

  it("refuses another currency", () => {
    expect(classifyWebTransaction(paid({ currency: "EUR" }), PROD)).to.equal("amount-mismatch");
  });
});

describe("resumableTransaction", () => {
  const attempts = (states: Record<string, WebAttemptState>) => {
    const stored: Record<string, { transactionId: number; createdAt: Timestamp; same: boolean }> = {};
    const asked: AskedAttempts = new Map();
    for (const [n, state] of Object.entries(states)) {
      const transactionId = 1000 + Number(n);
      stored[n] = { transactionId, createdAt: Timestamp.now(), same: true };
      asked.set(n, { state, transactionId });
    }
    return { stored, asked };
  };

  it("continues the newest unfinished one with the same content", () => {
    const { stored, asked } = attempts({ "1": "unfinished", "2": "unfinished", "10": "unfinished" });
    stored["10"].same = false;
    expect(resumableTransaction(stored, asked, (a) => a.same)).to.equal(1002);
  });

  it("continues an approved one whatever its content", () => {
    const { stored, asked } = attempts({ "1": "authorized", "2": "unfinished" });
    expect(resumableTransaction(stored, asked, () => false)).to.equal(1001);
  });

  it("starts anew after failed ones", () => {
    const { stored, asked } = attempts({ "1": "failed", "2": "not-created" });
    expect(resumableTransaction(stored, asked, () => true)).to.equal(null);
  });

  it("refuses next to a preparation still running or money that couldn't be booked", () => {
    for (const state of ["creating", "refused"] as const) {
      const { stored, asked } = attempts({ "1": state });
      expect(() => resumableTransaction(stored, asked, () => true), state).to.throw();
    }
    // Stored after we asked.
    const { stored } = attempts({ "1": "unfinished" });
    expect(() => resumableTransaction(stored, new Map(), () => true)).to.throw();
  });
});

describe("isWalleeFakeActive", () => {
  it("needs the functions emulator and a Firestore emulator", () => {
    const firestore = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
    expect(isWalleeFakeActive({})).to.equal(false);
    expect(isWalleeFakeActive({ FUNCTIONS_EMULATOR: "true" })).to.equal(false);
    expect(isWalleeFakeActive(firestore)).to.equal(false);
    expect(isWalleeFakeActive({ FUNCTIONS_EMULATOR: "true", ...firestore })).to.equal(true);
  });
});
