// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A stand-in for Wallee in the emulator (ADR-0055), so the e2e tests and a
 * local dev stack can walk an online payment: prepare, "Wallee's page",
 * return. One Firestore doc per transaction, `testing_wallee/{id}`; parallel
 * tests don't touch each other's.
 *
 * A test plays the person at Wallee: it intercepts the page's address
 * (`FAKE_PAYMENT_PAGE_ORIGIN`), sets the doc's `state` ("FULFILL", "FAILED",
 * "AUTHORIZED", …) and opens the doc's `returnUrl`. The amount, time and
 * environment a paid transaction has are filled in here.
 */

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import type { NewWebTransaction, WalleeApi, WalleeTransaction } from "./wallee";

/** `.invalid` never resolves (RFC 2606): only a test can answer there. */
export const FAKE_PAYMENT_PAGE_ORIGIN = "https://wallee.invalid";

const COLLECTION = "testing_wallee";

/** A transaction as the fake stores it; a test overrides what it needs. */
export type FakeWalleeTransaction = NewWebTransaction & {
  state: string;
} & Partial<Omit<WalleeTransaction, "id" | "state" | "authorizedOn">> & {
  authorizedOn?: Timestamp | null;
};

/**
 * Only inside the functions emulator with a Firestore emulator behind it.
 * No config of ours writes either variable, and a deployed function that
 * had FIRESTORE_EMULATOR_HOST could reach no real Firestore, so there would
 * be no real visit or bill a faked payment could settle.
 */
export function isWalleeFakeActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FUNCTIONS_EMULATOR === "true" && !!env.FIRESTORE_EMULATOR_HOST;
}

const AUTHORIZED_STATES = ["AUTHORIZED", "COMPLETED", "FULFILL"];

function toTransaction(id: number, stored: FakeWalleeTransaction): WalleeTransaction {
  const authorized = AUTHORIZED_STATES.includes(stored.state);
  const real = stored.reference.startsWith("P-");
  return {
    id,
    state: stored.state,
    authorizationAmount: stored.authorizationAmount ?? (authorized ? stored.amount : 0),
    currency: stored.currency ?? "CHF",
    authorizedOn: stored.authorizedOn?.toDate() ?? (authorized ? new Date() : null),
    merchantReference: stored.reference,
    userInterfaceType: stored.userInterfaceType ?? "PAYMENT_PAGE",
    terminalId: stored.terminalId ?? null,
    authorizationEnvironment:
      stored.authorizationEnvironment ?? (authorized ? (real ? "PRODUCTION" : "TEST") : null),
    paymentBrand: stored.paymentBrand ?? (authorized ? "TWINT" : null),
  };
}

export function firestoreFakeWallee(): WalleeApi {
  // Checked here as well, not only by the caller.
  if (!isWalleeFakeActive()) throw new Error("Wallee fake outside the emulator");
  const docOf = (id: number) => getFirestore().collection(COLLECTION).doc(String(id));

  async function paidWith(userInterfaceType: string): Promise<WalleeTransaction[]> {
    const snap = await getFirestore()
      .collection(COLLECTION)
      .where("state", "in", AUTHORIZED_STATES)
      .get();
    return snap.docs
      .map((d) => toTransaction(Number(d.id), d.data() as FakeWalleeTransaction))
      .filter((t) => t.userInterfaceType === userInterfaceType);
  }

  return {
    async getTransaction(id) {
      const snap = await docOf(id).get();
      if (!snap.exists) throw new Error(`Wallee fake: no transaction ${id}`);
      return toTransaction(id, snap.data() as FakeWalleeTransaction);
    },
    searchPaidTerminalTransactions: () => paidWith("TERMINAL"),
    searchPaidWebTransactions: () => paidWith("PAYMENT_PAGE"),
    async createWebTransaction(transaction) {
      // Unique without a counter that parallel tests would contend for.
      const id = Date.now() * 1000 + Math.floor(Math.random() * 1000);
      const stored: FakeWalleeTransaction = { ...transaction, state: "PENDING" };
      await docOf(id).create(stored);
      return toTransaction(id, stored);
    },
    async getPaymentPageUrl(id) {
      return `${FAKE_PAYMENT_PAGE_ORIGIN}/payment/${id}`;
    },
    getCustomerReceiptText: async () => null,
    isSignatureValid: async () => false,
    listWebhookListeners: async () => [],
  };
}
