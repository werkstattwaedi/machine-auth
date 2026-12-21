// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * cancelVisit (CHK-57, CHK-58, #872): who may cancel an open visit, what
 * stops it, what the cancelled checkout looks like — and that the jobs and
 * rules reading checkouts leave it alone.
 */

process.env.FUNCTIONS_EMULATOR = "true";

import { expect } from "chai";
import { Timestamp } from "firebase-admin/firestore";
import type { CallableRequest, HttpsError } from "firebase-functions/v2/https";
import type { RulesTestEnvironment } from "@firebase/rules-unit-testing";
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getFirestore,
  seedTestData,
} from "../emulator-helper";
import {
  cancelVisitHandler,
  type CancelVisitRequest,
} from "../../src/checkout/cancel_visit";
import { loadSameDayCandidates } from "../../src/invoice/close_checkout_and_get_payment";
import { APPROVAL_REPORT_WINDOW_MS } from "../../src/invoice/terminal_payment";
import { handlePurchaseMembership } from "../../src/membership/purchase";
import { handleUploadUsage } from "../../src/session/handle_upload_usage";
import { runStaleCheckoutReminders } from "../../src/checkout/stale_checkout_reminders";
import { runStatsExport } from "../../src/stats/export_job";
import { InMemorySink } from "../../src/stats/sink";

const OWNER = "alice";
const CHECKOUT = "co-visit";
const DAY_MS = 24 * 60 * 60 * 1000;

type Auth = { uid: string; token: Record<string, unknown> };

const ownDevice = (uid = OWNER): Auth => ({
  uid,
  token: { firebase: { sign_in_provider: "password" } },
});
const badgeSession: Auth = {
  uid: `tag:${OWNER}:nonce`,
  token: { tagCheckout: true, actsAs: OWNER, firebase: { sign_in_provider: "custom" } },
};
const codeSession: Auth = {
  uid: `tag:${OWNER}:nonce2`,
  token: {
    actsAs: OWNER,
    elevatedUntil: Date.now() + 15 * 60_000,
    firebase: { sign_in_provider: "custom" },
  },
};
const guest: Auth = {
  uid: "anon-1",
  token: { firebase: { sign_in_provider: "anonymous" } },
};

function cancel(auth: Auth | null, checkoutId: unknown = CHECKOUT) {
  return cancelVisitHandler({
    data: { checkoutId },
    ...(auth ? { auth } : {}),
  } as unknown as CallableRequest<CancelVisitRequest>);
}

async function refusal(
  p: Promise<unknown>,
): Promise<{ code: string; reason?: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as HttpsError;
    return { code: err.code, reason: (err.details as { reason?: string })?.reason };
  }
  throw new Error("expected a refusal");
}

async function seedVisit(fields: Record<string, unknown> = {}, id = CHECKOUT) {
  const db = getFirestore();
  await db.doc(`checkouts/${id}`).set({
    userId: db.doc(`users/${OWNER}`),
    status: "open",
    usageType: "regular",
    created: Timestamp.now(),
    workshopsVisited: [],
    persons: [{ name: "Alice", email: "alice@example.com", userType: "erwachsen" }],
    modifiedBy: OWNER,
    modifiedAt: Timestamp.now(),
    firebaseUid: badgeSession.uid,
    ...fields,
  });
}

const visit = async (id = CHECKOUT) =>
  (await getFirestore().doc(`checkouts/${id}`).get()).data()!;

const ITEM = {
  workshop: "holz",
  description: "Leim",
  origin: "manual",
  type: "material",
  catalogId: null,
  created: Timestamp.now(),
  quantity: 1,
  unitPrice: 2,
  totalPrice: 2,
};

async function seedToken(id = "04aa", uid = OWNER) {
  const db = getFirestore();
  await db.doc(`tokens/${id}`).set({ userId: db.doc(`users/${uid}`) });
}

async function seedAuthentication(
  id: string,
  fields: Record<string, unknown> = {},
  token = "04aa",
) {
  await getFirestore()
    .doc(`authentications/${id}`)
    .set({
      tokenId: getFirestore().doc(`tokens/${token}`),
      keySlot: 2,
      created: Timestamp.now(),
      inProgressAuth: null,
      ttlAt: null,
      ...fields,
    });
}

async function seedUsage(id: string, fields: Record<string, unknown>) {
  const db = getFirestore();
  await db.doc(`usage_machine/${id}`).set({
    userId: db.doc(`users/${OWNER}`),
    authenticationId: null,
    machine: db.doc("machine/saw"),
    startTime: Timestamp.now(),
    endTime: Timestamp.now(),
    billableSeconds: 60,
    checkoutItemRef: null,
    workshop: "holz",
    ...fields,
  });
}

describe("cancelVisit (Integration)", function () {
  this.timeout(20000);

  let env: RulesTestEnvironment;

  before(async () => {
    env = await setupEmulator();
  });
  after(async () => {
    await teardownEmulator();
  });
  beforeEach(async () => {
    await clearFirestore();
    await seedTestData({
      users: {
        [OWNER]: {
          firstName: "Alice",
          lastName: "Muster",
          email: "alice@example.com",
          permissions: [],
          roles: [],
          userType: "erwachsen",
        },
      },
    });
  });

  describe("who", () => {
    for (const [name, auth] of [
      ["the owner's own login", ownDevice()],
      ["a kiosk badge session", badgeSession],
      ["a kiosk code session", codeSession],
    ] as const) {
      it(`cancels for ${name}, stamped with the real uid`, async () => {
        await seedVisit();
        expect(await cancel(auth)).to.deep.equal({ cancelled: true });

        const c = await visit();
        expect(c.status).to.equal("cancelled");
        expect(c.cancelledAt).to.be.instanceOf(Timestamp);
        expect(c.cancelledBy).to.equal(OWNER);
        expect(c.modifiedBy).to.equal(OWNER);
        for (const field of ["closedAt", "statsFlushedAt", "billRef", "summary"]) {
          expect(c, field).not.to.have.property(field);
        }
        expect((await getFirestore().collection("bills").get()).size).to.equal(0);
      });
    }

    it("refuses a guest, on their own checkout and on a member's", async () => {
      await seedVisit({ userId: null, modifiedBy: guest.uid, firebaseUid: guest.uid });
      expect((await refusal(cancel(guest))).code).to.equal("permission-denied");
      await seedVisit();
      expect((await refusal(cancel(guest))).code).to.equal("permission-denied");
      expect((await visit()).status).to.equal("open");
    });

    it("refuses another person, an admin included", async () => {
      await seedVisit();
      const admin = { uid: "boss", token: { admin: true } };
      const otherBadge = { uid: "tag:bob:n", token: { actsAs: "bob" } };
      for (const auth of [ownDevice("bob"), otherBadge, admin]) {
        expect((await refusal(cancel(auth))).code).to.equal("permission-denied");
      }
      expect((await visit()).status).to.equal("open");
    });

    it("refuses an unauthenticated call, a missing checkout and a bad id", async () => {
      expect((await refusal(cancel(null))).code).to.equal("unauthenticated");
      expect((await refusal(cancel(ownDevice()))).code).to.equal("not-found");
      for (const id of [undefined, "", 7, "a/b/c"]) {
        // `undefined` would pick the default parameter.
        const call = cancel(ownDevice(), id === undefined ? null : id);
        expect((await refusal(call)).code).to.equal("invalid-argument");
      }
    });
  });

  describe("what stops it", () => {
    async function expectReason(reason: string) {
      expect(await refusal(cancel(badgeSession))).to.deep.equal({
        code: "failed-precondition",
        reason,
      });
    }

    it("a visit that isn't open", async () => {
      await seedVisit({ status: "closed", closedAt: Timestamp.now() });
      await expectReason("not-open");
      await seedVisit({ status: "awaiting_payment" });
      await expectReason("payment-pending");
      // An admin's cancellation of a closed visit (ADR-0042), even their own.
      await seedVisit({
        status: "cancelled",
        cancelledBy: OWNER,
        closedAt: Timestamp.now(),
      });
      await expectReason("not-open");
    });

    it("an item, even one that costs nothing", async () => {
      await seedVisit();
      await getFirestore()
        .collection(`checkouts/${CHECKOUT}/items`)
        .add({ ...ITEM, unitPrice: 0, totalPrice: 0 });
      await expectReason("has-costs");
      expect((await visit()).status).to.equal("open");
    });

    it("machine time linked to it whose row was deleted", async () => {
      await seedVisit();
      await seedUsage("u1", {
        checkoutItemRef: getFirestore().doc(`checkouts/${CHECKOUT}/items/gone`),
      });
      await expectReason("has-costs");
    });

    it("not machine time of other checkouts", async () => {
      await seedVisit();
      for (const [i, id] of ["co-visis", "co-visit0", "co-visiu", "a", "zz"].entries()) {
        await seedUsage(`u${i}`, {
          checkoutItemRef: getFirestore().doc(`checkouts/${id}/items/i1`),
        });
      }
      await cancel(badgeSession);
    });

    it("a terminal payment that may still be under way", async () => {
      const attempt = (ageMs: number) => ({
        terminalAttemptCount: 1,
        terminalAttempts: {
          "1": { createdAt: Timestamp.fromMillis(Date.now() - ageMs) },
        },
      });
      await seedVisit(attempt(60_000));
      await expectReason("payment-pending");

      // Declined or aborted long ago: no reason to keep the visit.
      await seedVisit(attempt(APPROVAL_REPORT_WINDOW_MS + 60_000));
      await cancel(badgeSession);
      expect(await visit()).not.to.have.property("terminalAttempts");
    });

    const ago = (min: number) => Timestamp.fromMillis(Date.now() - min * 60_000);
    const authRef = (id: string) => getFirestore().doc(`authentications/${id}`);

    it("a machine session that hasn't ended", async () => {
      await seedVisit();
      await seedToken("04aa");
      await seedToken("04bb");
      await seedAuthentication("done", { created: ago(40) });
      await seedUsage("u-done", {
        authenticationId: authRef("done"),
        endTime: ago(30),
      });
      await seedAuthentication("running", { created: ago(10) }, "04bb");
      await expectReason("machine-running");

      // The terminal uploads it at the end. (Not accumulated here.)
      await seedUsage("u-running", { authenticationId: authRef("running") });
      await cancel(badgeSession);
    });

    it("not the tap that ended a session, whichever of its records says so", async () => {
      await seedVisit();
      await seedToken();
      // One authentication, two sessions (the terminal's cache); the tap
      // that ended the second authenticated anew. Whole seconds: the end
      // may read slightly earlier than the tap.
      await seedAuthentication("start", { created: ago(50) });
      await seedUsage("a-later", {
        authenticationId: authRef("start"),
        endTime: Timestamp.fromMillis(ago(5).toMillis() - 2000),
      });
      await seedUsage("b-earlier", {
        authenticationId: authRef("start"),
        endTime: ago(40),
      });
      await seedAuthentication("end-tap", { created: ago(5) });
      await cancel(badgeSession);
    });

    it("a badge lifted too early only for an hour", async () => {
      await seedVisit();
      await seedToken();
      await seedAuthentication("lifted", { created: ago(58) });
      await expectReason("machine-running");
      await seedAuthentication("lifted", { created: ago(61) });
      await cancel(badgeSession);
    });

    it("not a handshake that never completed, an earlier day's or another person's badge", async () => {
      await seedVisit();
      await seedToken("04aa");
      await seedToken("04cc", "bob");
      await seedAuthentication("aborted", { inProgressAuth: { rndA: "a", rndB: "b" } });
      await seedAuthentication("old", {
        created: Timestamp.fromMillis(Date.now() - 2 * DAY_MS),
      });
      await seedAuthentication("bobs", {}, "04cc");
      await cancel(badgeSession);
    });
  });

  it("cancels a visit opened days ago and an empty purchase-only one", async () => {
    await seedVisit({
      created: Timestamp.fromMillis(Date.now() - 9 * DAY_MS),
      usageType: "materialbezug",
    });
    await cancel(ownDevice());
    expect((await visit()).status).to.equal("cancelled");
  });

  it("answers a repeated call like the first, without touching the visit again", async () => {
    await seedVisit();
    await cancel(badgeSession);
    const first = await visit();
    expect(await cancel(ownDevice())).to.deep.equal({ cancelled: true });
    expect(await visit()).to.deep.equal(first);
  });

  describe("races", () => {
    async function seedMachine() {
      const db = getFirestore();
      await db.doc("catalog/saw-hour").set({
        name: "Tischkreissäge",
        variants: [{ id: "default", pricingModel: "time", unitPrice: { default: 10 } }],
      });
      await db.doc("machine/saw").set({
        name: "Tischkreissäge",
        workshop: "holz",
        checkoutTemplateId: db.doc("catalog/saw-hour"),
        control: {},
      });
    }
    const upload = (round = 0) => {
      const end = 1_704_067_200 + round * 7200;
      return handleUploadUsage(
        {
          history: {
            machineId: { value: "saw" },
            records: [
              {
                userId: { value: OWNER },
                authenticationId: { value: `auth-${round}` },
                checkIn: BigInt(end - 3600),
                checkOut: BigInt(end),
                reason: undefined,
                activeSeconds: 0,
              },
            ],
          },
        },
        { masterKey: "", systemName: "" },
      );
    };
    const openVisits = () =>
      getFirestore().collection("checkouts").where("status", "==", "open").get();

    it("machine time after a cancellation opens a new checkout", async () => {
      await seedMachine();
      await seedVisit();
      await cancel(badgeSession);
      await upload();

      expect(
        (await getFirestore().collection(`checkouts/${CHECKOUT}/items`).get()).size,
      ).to.equal(0);
      const open = await openVisits();
      expect(open.size).to.equal(1);
      expect((await open.docs[0].ref.collection("items").get()).size).to.equal(1);
    });

    it("machine time uploaded during a cancellation never lands on the cancelled visit", async () => {
      await seedMachine();
      for (let round = 0; round < 8; round++) {
        await seedVisit({}, `co-${round}`);
        await Promise.allSettled([
          upload(round),
          cancel(badgeSession, `co-${round}`),
        ]);
        const open = await openVisits();
        expect(open.size, `round ${round}`).to.equal(1);
        const items = await open.docs[0].ref.collection("items").get();
        expect(items.docs.map((d) => d.get("quantity"))).to.deep.equal([1]);
        if (open.docs[0].id !== `co-${round}`) {
          expect((await visit(`co-${round}`)).status).to.equal("cancelled");
          const stray = await getFirestore()
            .collection(`checkouts/co-${round}/items`)
            .get();
          expect(stray.size).to.equal(0);
        }
        await open.docs[0].ref.update({ status: "closed" });
      }
    });

    it("a membership bought during a cancellation ends up on one open checkout", async function () {
      // Conflicting transactions wait seconds for each other in the emulator.
      this.timeout(90_000);
      const db = getFirestore();
      await db.doc("catalog/membership").set({
        name: "Mitgliedschaft",
        active: true,
        variants: [
          { id: "single", label: "Einzel", pricingModel: "direct", unitPrice: { default: 50 } },
        ],
      });
      await db
        .doc("config/catalog-references")
        .set({ membership: db.doc("catalog/membership") });
      for (let round = 0; round < 6; round++) {
        await seedVisit({}, `co-${round}`);
        // Staggered, so the cancellation falls into every phase of the purchase.
        const [bought] = await Promise.allSettled([
          handlePurchaseMembership({ type: "single" }, { authUid: OWNER, authToken: {} }),
          new Promise((r) => setTimeout(r, round * 8)).then(() =>
            cancel(ownDevice(), `co-${round}`),
          ),
        ]);
        expect(bought.status, `round ${round}`).to.equal("fulfilled");
        const cancelled = await db
          .collection("checkouts")
          .where("status", "==", "cancelled")
          .get();
        for (const c of cancelled.docs) {
          expect((await c.ref.collection("items").get()).size, `round ${round}`).to.equal(0);
        }
        const open = await openVisits();
        expect(open.size, `round ${round}`).to.equal(1);
        expect((await open.docs[0].ref.collection("items").get()).size).to.equal(1);
        await open.docs[0].ref.update({ status: "closed" });
      }
    });

    it("an item the person adds during a cancellation stops it or is refused", async () => {
      const client = env
        .authenticatedContext(OWNER, { firebase: { sign_in_provider: "password" } })
        .firestore();
      for (let round = 0; round < 8; round++) {
        const id = `co-${round}`;
        await seedVisit({}, id);
        const [added, cancelled] = await Promise.allSettled([
          client.collection(`checkouts/${id}/items`).add({
            ...ITEM,
            created: new Date(),
          }),
          cancel(ownDevice(), id),
        ]);
        const items = await getFirestore().collection(`checkouts/${id}/items`).get();
        const status = (await visit(id)).status;
        expect(
          [added.status, cancelled.status].filter((s) => s === "fulfilled"),
          `round ${round}`,
        ).to.have.length(1);
        expect(items.size).to.equal(status === "cancelled" ? 0 : 1);
      }
    });
  });

  describe("the jobs that read checkouts", () => {
    beforeEach(async () => {
      await seedVisit({ created: Timestamp.fromMillis(Date.now() - 2 * DAY_MS) });
      await cancel(badgeSession);
    });

    it("the statistics export emits nothing for it", async () => {
      const sink = new InMemorySink();
      const summary = await runStatsExport(new Date(), {
        db: getFirestore(),
        sink,
        salt: "s",
      });
      expect(summary["visits"].exported).to.equal(0);
      expect(summary["pending_flush"].exported).to.equal(0);
      expect(sink.tableRows("visits")).to.have.length(0);
      expect(await visit()).not.to.have.property("statsFlushedAt");
    });

    it("the same-day waiver doesn't count it", async () => {
      const db = getFirestore();
      expect(await loadSameDayCandidates(db, db.doc(`users/${OWNER}`))).to.deep.equal([]);
    });

    it("the reminder skips it", async () => {
      const summary = await runStaleCheckoutReminders();
      expect(summary.scanned).to.equal(0);
      expect(await visit()).not.to.have.property("remindersSent");
    });
  });
});
