// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The greeting of a badge tap (#872): which taps get one, and that a badge's
 * first screen and a membership's celebration are each used up exactly once.
 */

import { expect } from "chai";
import * as sinon from "sinon";
import { Timestamp } from "firebase-admin/firestore";
import type { KioskGreeting } from "@oww/shared";
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  seedTestData,
  getFirestore,
} from "../emulator-helper";
import { handleVerifyTagCheckout } from "../../src/checkout/verify_tag";
import * as kioskSession from "../../src/checkout/kiosk_session";
import * as greetingContext from "../../src/checkout/greeting_context";
import { generateValidPICCAndCMAC } from "../test-sdm-helper";

const BADGE = "04c339aa1e1890";
const OTHER_BADGE = "04c339aa1e1891";
const USER = "greetingUser";
const DAY_MS = 24 * 60 * 60 * 1000;
const CONFIG = {
  terminalKey: "00112233445566778899aabbccddeeff",
  masterKey: "fedcba9876543210fedcba9876543210",
  systemName: "test-system",
};

describe("Kiosk greeting of a badge tap (Integration)", () => {
  let counter: number;

  before(async function () {
    this.timeout(10000);
    await setupEmulator();
  });
  after(teardownEmulator);

  beforeEach(async () => {
    await clearFirestore();
    counter = 0;
    await seedTestData({
      tokens: {
        [BADGE]: { userId: `/users/${USER}`, label: "" },
        [OTHER_BADGE]: { userId: `/users/${USER}`, label: "" },
      },
      users: {
        [USER]: {
          firstName: "Mira",
          lastName: "Muster",
          termsAcceptedAt: Timestamp.now(),
          permissions: [],
          roles: [],
          activeMembership: null,
        },
      },
    });
  });
  afterEach(() => sinon.restore());

  const db = () => getFirestore();

  async function tap(badge = BADGE): Promise<KioskGreeting | null> {
    const { picc, cmac } = generateValidPICCAndCMAC(
      badge,
      ++counter,
      CONFIG.terminalKey,
      CONFIG.masterKey,
      CONFIG.systemName
    );
    const response = await handleVerifyTagCheckout({ picc, cmac }, CONFIG);
    if (!response.registered) throw new Error("badge not registered");
    expect(response.customToken).to.be.a("string");
    return response.greeting;
  }

  async function addVisit(
    daysAgo: number,
    fields: Record<string, unknown> = {}
  ): Promise<void> {
    await db().collection("checkouts").add({
      userId: db().doc(`users/${USER}`),
      status: "closed",
      usageType: "regular",
      created: Timestamp.fromMillis(Date.now() - daysAgo * DAY_MS),
      workshopsVisited: [],
      persons: [],
      ...fields,
    });
  }

  async function addMembership(id: string): Promise<void> {
    await db().doc(`memberships/${id}`).set({
      type: "single",
      status: "active",
      ownerUserId: db().doc(`users/${USER}`),
      members: [db().doc(`users/${USER}`)],
    });
    await db()
      .doc(`users/${USER}`)
      .update({ activeMembership: db().doc(`memberships/${id}`) });
  }

  const firstGreetedAt = async (badge = BADGE) =>
    (await db().doc(`tokens/${badge}`).get()).get("firstGreetedAt");
  const celebrated = async () =>
    (await db().doc(`users/${USER}`).get()).get("celebratedMembershipId");

  /** Move the badge's first greeting out of its ten minutes. */
  const ageFirstGreeting = () =>
    db()
      .doc(`tokens/${BADGE}`)
      .update({ firstGreetedAt: Timestamp.fromMillis(Date.now() - 11 * 60 * 1000) });

  async function expectRejected(promise: Promise<unknown>, message: string) {
    let error: Error | undefined;
    await promise.catch((err: Error) => (error = err));
    expect(error?.message).to.contain(message);
  }

  const isFirstBadge = (g: KioskGreeting | null) =>
    g !== null && g.layout === "steps" && g.countdownSeconds === null;

  it("explains the kiosk on a badge's first tap, then greets as usual", async () => {
    const first = await tap();
    expect(isFirstBadge(first)).to.equal(true);
    expect(first!.tiles).to.have.length(3);
    expect(first!.title).to.contain("Mira");
    expect(await firstGreetedAt()).to.be.instanceOf(Timestamp);

    await ageFirstGreeting();
    const second = await tap();
    expect(second).to.deep.include({ layout: "standard", countdownSeconds: 8 });
    expect(second!.howto).to.be.a("string");
  });

  it("counts a person's purchase-only and Begleitung days, on their own account only", async () => {
    await db().doc(`tokens/${BADGE}`).update({ firstGreetedAt: Timestamp.now() });
    for (const day of [2, 3, 4]) await addVisit(day);
    await addVisit(5, { usageType: "materialbezug" });
    await addVisit(6, { status: "cancelled" });
    await addVisit(7, {
      userId: db().doc("users/someoneElse"),
      persons: [{ name: "Mira Muster" }],
    });
    expect((await tap())!.countdownSeconds).to.equal(8);

    await addVisit(8, { usageType: "materialbezug" });
    expect(await tap()).to.deep.include({ countdownSeconds: 5, howto: null });
  });

  it("runs the countdown on a new badge of somebody who has been here", async () => {
    await addVisit(3);
    const greeting = await tap();
    expect(greeting!.countdownSeconds).to.equal(8);
    expect(await firstGreetedAt()).to.be.instanceOf(Timestamp);
  });

  it("answers neither of two quick taps with a countdown", async function () {
    this.timeout(30000); // the emulator takes seconds to settle contention
    // The lower counter may lose the race and be refused.
    const taps = await Promise.allSettled([tap(), tap()]);
    const greetings = taps.flatMap((t) =>
      t.status === "fulfilled" ? [t.value] : []
    );
    expect(greetings).to.not.have.length(0);
    expect(greetings.every(isFirstBadge)).to.equal(true);
  });

  it("explains again after a bounced tap, also right after buying the badge", async () => {
    await addVisit(0, { usageType: "materialbezug" });
    expect(isFirstBadge(await tap())).to.equal(true);
    const noted = await firstGreetedAt();
    expect(isFirstBadge(await tap())).to.equal(true);
    expect((await firstGreetedAt()).isEqual(noted)).to.equal(true);
  });

  it("greets as usual once a visit was started, but not after a cancelled one", async () => {
    await tap();
    await addVisit(0, { status: "cancelled" });
    expect(isFirstBadge(await tap())).to.equal(true);
    await addVisit(0);
    expect((await tap())!.countdownSeconds).to.equal(8);
  });

  it("explains again when the first tap's session could not be minted", async () => {
    const mint = sinon
      .stub(kioskSession, "mintKioskSessionToken")
      .rejects(new Error("mint failed"));
    await expectRejected(tap(), "mint failed");
    expect(await firstGreetedAt()).to.be.instanceOf(Timestamp);
    mint.restore();
    expect(isFirstBadge(await tap())).to.equal(true);
  });

  it("refuses a tap whose profile can't be read, and lets the same tap retry", async () => {
    const unhandled = sinon.spy();
    process.on("unhandledRejection", unhandled);
    try {
      const read = sinon
        .stub(kioskSession, "buildKioskUserPayload")
        .rejects(Object.assign(new Error("unavailable"), { code: 14 }));
      await expectRejected(tap(), "unavailable");
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled.called).to.equal(false);
      const token = await db().doc(`tokens/${BADGE}`).get();
      expect(token.get("lastSdmCounter")).to.equal(undefined);
      expect(token.get("firstGreetedAt")).to.equal(undefined);
      read.restore();
      counter--; // the same read of the badge
      expect(isFirstBadge(await tap())).to.equal(true);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("keeps the flags for later when the tap lands elsewhere", async () => {
    await addMembership("m1");
    await addVisit(0, { status: "open" });
    expect(await tap()).to.equal(null);
    expect(await firstGreetedAt()).to.equal(undefined);
    expect(await celebrated()).to.equal(undefined);
  });

  it("does not greet before the profile is complete", async () => {
    await db().doc(`users/${USER}`).update({ termsAcceptedAt: null });
    expect(await tap()).to.equal(null);
    expect(await firstGreetedAt()).to.equal(undefined);
  });

  it("greets past a visit waiting for its terminal payment", async () => {
    await addVisit(0, { status: "awaiting_payment" });
    expect(isFirstBadge(await tap())).to.equal(true);
  });

  it("celebrates a membership once, after the first-badge screen", async () => {
    await addMembership("m1");
    expect(isFirstBadge(await tap())).to.equal(true);
    expect(await celebrated()).to.equal(undefined);

    await ageFirstGreeting();
    expect((await tap())!.countdownSeconds).to.equal(8);
    expect(await celebrated()).to.equal("m1");

    // A renewal keeps the membership; a new one after a lapse is another.
    await db().doc("memberships/m1").update({ validUntil: Timestamp.now() });
    await tap();
    expect(await celebrated()).to.equal("m1");
    await addMembership("m2");
    await tap();
    expect(await celebrated()).to.equal("m2");
  });

  it("does not celebrate a membership that doesn't list the person", async () => {
    await addVisit(3);
    await addMembership("m1");
    await db().doc("memberships/m1").update({ members: [] });
    await tap();
    expect(await celebrated()).to.equal(undefined);
  });

  it("lets the tap through when the visits can't be read", async () => {
    const load = sinon
      .stub(greetingContext, "loadOwnVisits")
      .rejects(new Error("unavailable"));
    // Maybe a first tap ever: no countdown, and the real one is kept.
    expect(isFirstBadge(await tap())).to.equal(true);
    expect(await firstGreetedAt()).to.equal(undefined);

    load.restore();
    expect(isFirstBadge(await tap())).to.equal(true);
    expect(await firstGreetedAt()).to.be.instanceOf(Timestamp);

    await ageFirstGreeting();
    sinon.stub(greetingContext, "loadOwnVisits").rejects(new Error("unavailable"));
    expect(await tap()).to.deep.include({
      layout: "standard",
      countdownSeconds: 8,
    });
  });

  it("remembers the first greeting per badge", async () => {
    await tap();
    await addVisit(1);
    expect(await firstGreetedAt(OTHER_BADGE)).to.equal(undefined);
    expect((await tap(OTHER_BADGE))!.countdownSeconds).to.equal(8);
    expect(await firstGreetedAt(OTHER_BADGE)).to.be.instanceOf(Timestamp);
  });
});
