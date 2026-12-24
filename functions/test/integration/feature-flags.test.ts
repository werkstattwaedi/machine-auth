// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Feature flags (ADR-0058): an admin switches one for everyone or for one
// account, and the server's own check reads both.

import { expect } from "chai";
import type { CallableRequest } from "firebase-functions/v2/https";
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getFirestore,
  seedTestData,
} from "../emulator-helper";
import {
  hasFeature,
  setFeatureFlagHandler,
  setUserFeatureFlagHandler,
} from "../../src/feature_flags/feature_flags";

const USER = "member-1";
const ADMIN = "admin-1";
const flag = "walleeWeb";

function request(data: unknown, admin = true): CallableRequest<unknown> {
  return { data, auth: { uid: ADMIN, token: { admin } } } as unknown as CallableRequest<unknown>;
}

async function expectHttpsError(call: Promise<unknown>, code: string): Promise<void> {
  const err = await call.then(
    () => null,
    (e) => e
  );
  expect(err?.code, err?.message).to.equal(code);
}

describe("feature flags (ADR-0058)", () => {
  before(async function () {
    this.timeout(10000);
    await setupEmulator();
  });
  after(async () => teardownEmulator());

  const userRef = () => getFirestore().collection("users").doc(USER);
  const audit = async () =>
    (await getFirestore().collection("audit_log").where("collection", "==", "config").get()).docs;

  beforeEach(async () => {
    await clearFirestore();
    await seedTestData({
      users: { [USER]: { firstName: "Mia", lastName: "Member", roles: [], permissions: [] } },
    });
  });

  it("is off until switched on for everyone, guests included", async () => {
    expect(await hasFeature(flag, null)).to.equal(false);
    expect(await setFeatureFlagHandler(request({ flag, enabled: true }))).to.deep.equal({
      changed: true,
    });
    expect(await hasFeature(flag, null)).to.equal(true);
    expect(await hasFeature(flag, userRef())).to.equal(true);
  });

  it("audits a switch once, and keeps who did it out of the public doc", async () => {
    await setFeatureFlagHandler(request({ flag, enabled: true }));
    await setFeatureFlagHandler(request({ flag, enabled: true }));
    const entries = await audit();
    expect(entries).to.have.length(1);
    expect(entries[0].data()).to.deep.include({
      docId: "flags",
      actorUid: ADMIN,
      after: { values: { [flag]: true } },
    });
    const doc = await getFirestore().doc("config/flags").get();
    expect(Object.keys(doc.data()!)).to.have.members(["values", "modifiedAt"]);
  });

  it("gives one account its own value, and takes it back", async () => {
    await setUserFeatureFlagHandler(request({ userId: USER, flag, enabled: true }));
    expect(await hasFeature(flag, userRef())).to.equal(true);
    expect(await hasFeature(flag, null)).to.equal(false);

    await setFeatureFlagHandler(request({ flag, enabled: true }));
    await setUserFeatureFlagHandler(request({ userId: USER, flag, enabled: false }));
    expect(await hasFeature(flag, userRef())).to.equal(false);

    await setUserFeatureFlagHandler(request({ userId: USER, flag, enabled: null }));
    expect(await hasFeature(flag, userRef())).to.equal(true);
    expect((await userRef().get()).data()).to.not.have.property("featureFlags");
  });

  it("refuses non-admins, unknown flags, bad values and unknown people", async () => {
    await expectHttpsError(
      setFeatureFlagHandler(request({ flag, enabled: true }, false)),
      "permission-denied"
    );
    await expectHttpsError(
      setUserFeatureFlagHandler(request({ userId: USER, flag, enabled: true }, false)),
      "permission-denied"
    );
    await expectHttpsError(
      setFeatureFlagHandler(request({ flag: "toString", enabled: true })),
      "invalid-argument"
    );
    await expectHttpsError(
      setFeatureFlagHandler(request({ flag, enabled: null })),
      "invalid-argument"
    );
    await expectHttpsError(
      setUserFeatureFlagHandler(request({ userId: "nobody", flag, enabled: true })),
      "not-found"
    );
  });
});
