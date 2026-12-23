// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * @fileoverview Regression coverage for the scheduled
 * `cleanupAbandonedCheckouts` function (issues #151, #318).
 *
 * The Functions emulator is NOT started in this harness — we invoke
 * `runCleanupAbandonedCheckouts` directly against the Firestore and
 * Auth emulators so the test is independent of the scheduler runtime.
 *
 * The job reaps throwaway auth principals idle beyond
 * ANON_USER_RETENTION_HOURS AND the
 * abandoned anonymous carts they created (via the `firebaseUid` field,
 * which carries the creating principal's `request.auth.uid`). Two
 * invariants are pinned here because breaking either one destroys
 * records (incident 2026-09: kiosk sessions matched as anonymous and
 * their closed, billed checkouts were deleted):
 *
 *   - only principals with no provider, no e-mail and no phone are
 *     reaped — password-less login-code accounts never are;
 *   - only `status == "open"`, `userId == null` carts are deleted —
 *     closed, billed or user-owned checkouts survive their principal.
 */

process.env.FUNCTIONS_EMULATOR = "true";

import { expect } from "chai";
import { Timestamp } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getFirestore,
} from "../emulator-helper";
import {
  ANON_USER_RETENTION_HOURS,
  runCleanupAbandonedCheckouts,
} from "../../src/checkout/cleanup_abandoned_checkouts";
import type { CheckoutEntity } from "../../src/types/firestore_entities";

const HOUR_MS = 60 * 60 * 1000;

interface SeedCheckoutOpts {
  status?: "open" | "closed";
  ageHours: number;
  /** doc id under /users; omit or pass null for anon (no userId). */
  userId?: string | null;
  /**
   * Firebase Auth UID stamped at create time. For seeded test data this
   * is the anon UID for anon-created checkouts, the real-user UID for
   * signed-in creates, the `tag:` session uid for kiosk visits, or null
   * for system / admin-SDK imports.
   */
  firebaseUid?: string | null;
  /** doc id under /bills — set on closed, billed checkouts. */
  billRef?: string | null;
  itemCount?: number;
}

async function seedCheckout(id: string, opts: SeedCheckoutOpts): Promise<void> {
  const db = getFirestore();
  const created = Timestamp.fromMillis(Date.now() - opts.ageHours * HOUR_MS);
  const userRef = opts.userId ? db.doc(`users/${opts.userId}`) : null;

  const checkout: CheckoutEntity = {
    userId: userRef as CheckoutEntity["userId"],
    status: opts.status ?? "open",
    usageType: "regular",
    created,
    workshopsVisited: ["holz"],
    persons: [],
    modifiedBy: null,
    modifiedAt: created,
    firebaseUid: opts.firebaseUid ?? null,
    billRef: opts.billRef ? db.doc(`bills/${opts.billRef}`) : null,
  };

  await db.collection("checkouts").doc(id).set(checkout);

  for (let i = 0; i < (opts.itemCount ?? 0); i++) {
    await db
      .collection("checkouts")
      .doc(id)
      .collection("items")
      .doc(`item-${i}`)
      .set({
        workshop: "holz",
        description: `Item ${i}`,
        origin: "manual",
        catalogId: null,
        created,
        quantity: 1,
        unitPrice: 10,
        totalPrice: 10,
      });
  }
}

async function checkoutExists(id: string): Promise<boolean> {
  const snap = await getFirestore().collection("checkouts").doc(id).get();
  return snap.exists;
}

async function itemCount(id: string): Promise<number> {
  const snap = await getFirestore()
    .collection("checkouts")
    .doc(id)
    .collection("items")
    .get();
  return snap.size;
}

/**
 * Create a provider-less Firebase Auth user via the admin SDK's
 * `importUsers` path so we can synthesize an arbitrary
 * `lastLoginAt` (millis) — `createUser` doesn't accept that field
 * and the emulator doesn't let us "rewind" sign-ins after the fact.
 * `providerData: []` is what anonymous sign-ins, custom-token kiosk
 * sessions AND password-less login-code accounts all look like; the
 * optional `email` / `phoneNumber` is what tells them apart.
 */
async function seedNoProviderUser(
  uid: string,
  lastSignInAgeHours: number,
  identity: { email?: string; phoneNumber?: string } = {},
): Promise<void> {
  const lastLoginAt = Date.now() - lastSignInAgeHours * HOUR_MS;
  await getAuth().importUsers([
    {
      uid,
      ...identity,
      providerData: [],
      metadata: {
        creationTime: new Date(lastLoginAt).toUTCString(),
        lastSignInTime: new Date(lastLoginAt).toUTCString(),
      },
    },
  ]);
}

/** Anonymous web visitor: no provider, no e-mail, no phone. */
async function seedAnonUser(uid: string, lastSignInAgeHours: number): Promise<void> {
  await seedNoProviderUser(uid, lastSignInAgeHours);
}

/** Create a non-anon (email/password) user via the admin SDK. */
async function seedEmailUser(uid: string, email: string): Promise<void> {
  await getAuth().createUser({
    uid,
    email,
    password: "irrelevant-test-pw",
  });
}

async function authUserExists(uid: string): Promise<boolean> {
  try {
    await getAuth().getUser(uid);
    return true;
  } catch {
    return false;
  }
}

async function clearAuth(): Promise<void> {
  // Delete all auth users between tests so the listUsers scan is
  // deterministic. The emulator exposes deleteUsers via the admin
  // SDK; iterate the full list and call it.
  const all: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await getAuth().listUsers(1000, pageToken);
    for (const u of page.users) all.push(u.uid);
    pageToken = page.pageToken;
  } while (pageToken);
  if (all.length > 0) {
    await getAuth().deleteUsers(all);
  }
}

describe("cleanupAbandonedCheckouts (Integration)", () => {
  before(async function () {
    this.timeout(10000);
    await setupEmulator();
  });

  after(async () => {
    await teardownEmulator();
  });

  beforeEach(async () => {
    await clearFirestore();
    await clearAuth();
  });

  it("deletes expired anon user AND their checkout (with items)", async () => {
    await seedAnonUser("anon-expired", ANON_USER_RETENTION_HOURS + 1);
    await seedCheckout("co-expired", {
      status: "open",
      ageHours: ANON_USER_RETENTION_HOURS + 0.1,
      userId: null,
      firebaseUid: "anon-expired",
      itemCount: 2,
    });

    const result = await runCleanupAbandonedCheckouts();

    expect(result.expiredUsers).to.equal(1);
    expect(result.deletedUsers).to.equal(1);
    expect(result.deletedCheckoutCount).to.equal(1);
    expect(result.deletedCheckoutIds).to.deep.equal(["co-expired"]);
    expect(result.keptCheckoutCount).to.equal(0);
    expect(await checkoutExists("co-expired")).to.be.false;
    // Items subcollection is gone too.
    expect(await itemCount("co-expired")).to.equal(0);
    expect(await authUserExists("anon-expired")).to.be.false;
  });

  it("keeps a guest's cart and session while an online payment may still arrive", async () => {
    await seedAnonUser("anon-paying", ANON_USER_RETENTION_HOURS + 1);
    await seedCheckout("co-paying", {
      status: "open",
      ageHours: ANON_USER_RETENTION_HOURS + 0.1,
      userId: null,
      firebaseUid: "anon-paying",
    });
    const attempt = (ageHours: number) => ({
      "webAttempts.1": {
        transactionId: 1,
        createdAt: Timestamp.fromMillis(Date.now() - ageHours * HOUR_MS),
      },
    });
    const ref = getFirestore().doc("checkouts/co-paying");
    await ref.update(attempt(1));
    const kept = await runCleanupAbandonedCheckouts();
    expect(kept).to.include({ deletedUsers: 0, deletedCheckoutCount: 0 });
    expect(await checkoutExists("co-paying")).to.be.true;
    expect(await authUserExists("anon-paying")).to.be.true;

    // Long over at Wallee: the cart holds personal data and goes.
    await ref.update(attempt(8 * 24));
    expect(await runCleanupAbandonedCheckouts()).to.include({ deletedUsers: 1, deletedCheckoutCount: 1 });
  });

  it("does NOT delete authenticated checkouts regardless of age", async () => {
    // The exact bug surfaced by issue #318: the old time-based reaper
    // nuked a signed-in user's open cart after 24h, losing their work.
    // The new job operates only via the `firebaseUid` join against
    // the expired-anon-user list, so an arbitrarily-old signed-in
    // checkout (whose firebaseUid is a real-user UID, not in that
    // list) is preserved.
    await seedCheckout("co-auth-old", {
      status: "open",
      ageHours: ANON_USER_RETENTION_HOURS * 10,
      userId: "alice",
      firebaseUid: "alice",
      itemCount: 1,
    });

    const result = await runCleanupAbandonedCheckouts();

    expect(result.deletedCheckoutCount).to.equal(0);
    expect(await checkoutExists("co-auth-old")).to.be.true;
    expect(await itemCount("co-auth-old")).to.equal(1);
  });

  it("does NOT delete recent anon user (< retention window)", async () => {
    await seedAnonUser("anon-recent", 1);
    await seedCheckout("co-recent-anon", {
      status: "open",
      ageHours: ANON_USER_RETENTION_HOURS + 5, // stale doc but user is fresh
      userId: null,
      firebaseUid: "anon-recent",
    });

    const result = await runCleanupAbandonedCheckouts();
    expect(result.expiredUsers).to.equal(0);
    expect(result.deletedCheckoutCount).to.equal(0);
    expect(await checkoutExists("co-recent-anon")).to.be.true;
    expect(await authUserExists("anon-recent")).to.be.true;
  });

  it("does NOT delete email/password users (they are not anonymous)", async () => {
    await seedEmailUser("real-1", "real@example.com");

    const result = await runCleanupAbandonedCheckouts();
    expect(result.anonymousUsers).to.equal(0);
    expect(result.deletedUsers).to.equal(0);
    expect(await authUserExists("real-1")).to.be.true;
  });

  it("does NOT treat a password-less e-mail account as anonymous", async () => {
    // The login-code flow creates accounts with `createUser({ email })`
    // and signs them in via custom token — their provider list is as
    // empty as an anonymous visitor's. A member idle for months must
    // keep both their account and the checkout they made while signed in.
    await seedNoProviderUser("member-idle", ANON_USER_RETENTION_HOURS * 20, {
      email: "idle@example.com",
    });
    await seedCheckout("co-member-idle", {
      status: "closed",
      ageHours: ANON_USER_RETENTION_HOURS * 20,
      userId: "member-idle",
      firebaseUid: "member-idle",
      billRef: "bill-idle",
      itemCount: 1,
    });

    const result = await runCleanupAbandonedCheckouts();
    expect(result.anonymousUsers).to.equal(0);
    expect(result.deletedUsers).to.equal(0);
    expect(result.deletedCheckoutCount).to.equal(0);
    expect(await authUserExists("member-idle")).to.be.true;
    expect(await checkoutExists("co-member-idle")).to.be.true;
    expect(await itemCount("co-member-idle")).to.equal(1);
  });

  it("does NOT treat a phone-auth account as anonymous", async () => {
    await seedNoProviderUser("member-phone", ANON_USER_RETENTION_HOURS * 20, {
      phoneNumber: "+41791234567",
    });

    const result = await runCleanupAbandonedCheckouts();
    expect(result.anonymousUsers).to.equal(0);
    expect(result.deletedUsers).to.equal(0);
    expect(await authUserExists("member-phone")).to.be.true;
  });

  it("reaps a stale kiosk session but keeps its closed, billed visit", async () => {
    // A kiosk badge tap mints a `tag:<userId>:<nonce>` custom-token
    // session: no provider, no e-mail — a throwaway principal like an
    // anonymous visitor, but the checkout it created is a member's
    // visit with a bill attached. The session may go, the visit stays.
    await seedNoProviderUser("tag:member-1:abc", ANON_USER_RETENTION_HOURS + 1);
    await seedCheckout("co-kiosk-closed", {
      status: "closed",
      ageHours: ANON_USER_RETENTION_HOURS + 1,
      userId: "member-1",
      firebaseUid: "tag:member-1:abc",
      billRef: "bill-1",
      itemCount: 2,
    });

    const result = await runCleanupAbandonedCheckouts();
    expect(result.expiredUsers).to.equal(1);
    expect(result.deletedUsers).to.equal(1);
    expect(result.deletedCheckoutCount).to.equal(0);
    expect(result.keptCheckoutCount).to.equal(1);
    expect(await authUserExists("tag:member-1:abc")).to.be.false;
    expect(await checkoutExists("co-kiosk-closed")).to.be.true;
    expect(await itemCount("co-kiosk-closed")).to.equal(2);
  });

  it("keeps an open checkout that belongs to a user (not an anonymous cart)", async () => {
    // A member's visit left open at the kiosk is a stale visit for
    // `staleCheckoutReminders` to chase, not an abandoned anonymous cart.
    await seedNoProviderUser("tag:member-2:xyz", ANON_USER_RETENTION_HOURS + 1);
    await seedCheckout("co-kiosk-open", {
      status: "open",
      ageHours: ANON_USER_RETENTION_HOURS + 1,
      userId: "member-2",
      firebaseUid: "tag:member-2:xyz",
      itemCount: 1,
    });

    const result = await runCleanupAbandonedCheckouts();
    expect(result.deletedUsers).to.equal(1);
    expect(result.deletedCheckoutCount).to.equal(0);
    expect(result.keptCheckoutCount).to.equal(1);
    expect(await checkoutExists("co-kiosk-open")).to.be.true;
    expect(await itemCount("co-kiosk-open")).to.equal(1);
  });

  it("processes a mixed batch: expired anon reaped, others survive", async () => {
    // Expired anon + their checkout — reaped.
    await seedAnonUser("anon-A", ANON_USER_RETENTION_HOURS + 2);
    await seedCheckout("co-A", {
      status: "open",
      ageHours: ANON_USER_RETENTION_HOURS + 1,
      userId: null,
      firebaseUid: "anon-A",
      itemCount: 3,
    });

    // Fresh anon + their checkout — kept.
    await seedAnonUser("anon-B", 2);
    await seedCheckout("co-B", {
      status: "open",
      ageHours: 1,
      userId: null,
      firebaseUid: "anon-B",
    });

    // Signed-in user's open checkout, old — kept (the bug fix). The
    // firebaseUid is a real-user UID, which never appears in the
    // expired-anon-user list the cleanup queries against.
    await seedCheckout("co-auth", {
      status: "open",
      ageHours: ANON_USER_RETENTION_HOURS * 5,
      userId: "bob",
      firebaseUid: "bob",
      itemCount: 2,
    });

    // Real email-password user — irrelevant, never touched.
    await seedEmailUser("real-C", "c@example.com");

    const result = await runCleanupAbandonedCheckouts();
    expect(result.expiredUsers).to.equal(1);
    expect(result.deletedUsers).to.equal(1);
    expect(result.deletedCheckoutIds).to.deep.equal(["co-A"]);

    expect(await checkoutExists("co-A")).to.be.false;
    expect(await itemCount("co-A")).to.equal(0);
    expect(await authUserExists("anon-A")).to.be.false;

    expect(await checkoutExists("co-B")).to.be.true;
    expect(await authUserExists("anon-B")).to.be.true;
    expect(await checkoutExists("co-auth")).to.be.true;
    expect(await itemCount("co-auth")).to.equal(2);
    expect(await authUserExists("real-C")).to.be.true;
  });

  it("expires the anon user even when they have no checkouts", async () => {
    // A visitor who signed in anonymously but bounced before any
    // Firestore write — their auth record should still be cleaned up.
    await seedAnonUser("anon-no-co", ANON_USER_RETENTION_HOURS + 3);

    const result = await runCleanupAbandonedCheckouts();
    expect(result.expiredUsers).to.equal(1);
    expect(result.deletedUsers).to.equal(1);
    expect(result.deletedCheckoutCount).to.equal(0);
    expect(await authUserExists("anon-no-co")).to.be.false;
  });

  it("keeps a closed anonymous checkout when its anon user expires", async () => {
    // An anonymous visitor who paid at the web checkout: the auth
    // principal is disposable, the closed checkout is the receipt a
    // bill points at (issue #364 tolerates the gap, but never create it).
    await seedAnonUser("anon-closed", ANON_USER_RETENTION_HOURS + 1);
    await seedCheckout("co-closed", {
      status: "closed",
      ageHours: 1,
      userId: null,
      firebaseUid: "anon-closed",
      billRef: "bill-closed",
      itemCount: 1,
    });

    const result = await runCleanupAbandonedCheckouts();
    expect(result.deletedUsers).to.equal(1);
    expect(result.deletedCheckoutCount).to.equal(0);
    expect(result.keptCheckoutCount).to.equal(1);
    expect(await authUserExists("anon-closed")).to.be.false;
    expect(await checkoutExists("co-closed")).to.be.true;
    expect(await itemCount("co-closed")).to.equal(1);
  });

  it("keeps a closed anonymous checkout even before its bill is linked", async () => {
    // A closed checkout without a bill link (legacy data, or a hand edit)
    // must survive too — status alone protects it.
    await seedAnonUser("anon-closing", ANON_USER_RETENTION_HOURS + 1);
    await seedCheckout("co-closing", {
      status: "closed",
      ageHours: 1,
      userId: null,
      firebaseUid: "anon-closing",
    });

    const result = await runCleanupAbandonedCheckouts();
    expect(result.deletedCheckoutCount).to.equal(0);
    expect(await checkoutExists("co-closing")).to.be.true;
  });

  it("returns zero counts when there is nothing to reap", async () => {
    await seedAnonUser("anon-fresh", 0.5);
    const result = await runCleanupAbandonedCheckouts();
    expect(result.expiredUsers).to.equal(0);
    expect(result.deletedUsers).to.equal(0);
    expect(result.deletedCheckoutCount).to.equal(0);
  });

  it("respects an injected `now` for boundary testing", async () => {
    // Seed a user whose lastSignInTime is one minute INSIDE the keep
    // window (just on the fresh side of the cutoff). The runner uses
    // a now-of-our-choosing so we don't race with wall-clock drift.
    // lastSignInTime is recorded by the Auth emulator at second
    // resolution, so the test allowances are in seconds, not ms.
    await seedAnonUser("anon-just-fresh", ANON_USER_RETENTION_HOURS - 1 / 60);
    await seedCheckout("co-just-fresh", {
      status: "open",
      ageHours: 1,
      userId: null,
      firebaseUid: "anon-just-fresh",
    });

    const now = new Date();
    const result = await runCleanupAbandonedCheckouts(now);
    expect(result.deletedUsers).to.equal(0);
    expect(await authUserExists("anon-just-fresh")).to.be.true;

    // Advance the clock by 5 minutes — pushes lastSignInTime past the
    // cutoff with margin to spare for the emulator's second-resolution
    // metadata rounding.
    const later = new Date(now.getTime() + 5 * 60 * 1000);
    const result2 = await runCleanupAbandonedCheckouts(later);
    expect(result2.deletedUsers).to.equal(1);
    expect(await authUserExists("anon-just-fresh")).to.be.false;
    expect(await checkoutExists("co-just-fresh")).to.be.false;
  });

});
