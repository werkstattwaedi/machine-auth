// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What every part of the MCP server rests on (ADR-0055): the capability
 * check against real accounts, ending a grant, and erasure.
 */

import { expect } from "chai";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import type { McpScope } from "@oww/shared";
import {
  clearFirestore,
  createGoogleUser,
  GOOGLE_TOKEN,
  setupEmulator,
  teardownEmulator,
} from "../emulator-helper";
import {
  AccessRefusedError,
  CAPABILITIES,
  requireCapability,
  requirePageAccount,
  requirePageCapability,
  resolveAccount,
} from "../../src/mcp/capabilities";
import { revokeGrant } from "../../src/mcp/cleanup";
import { mcpCollections } from "../../src/mcp/entities";
import { eraseSubject } from "../../src/privacy/erase_subject";
import { InMemorySink } from "../../src/stats/sink";

const TOUCHED = [{ collection: "bills", ids: "any" as const }];
const READ: McpScope[] = ["read", "offline_access"];

function page(uid: string, claims: Record<string, unknown> = {}): CallableRequest<unknown> {
  return { data: {}, auth: { uid, token: { ...GOOGLE_TOKEN, ...claims } } } as unknown as CallableRequest<unknown>;
}

async function reasonOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AccessRefusedError) return err.reason;
    const e = err as { code: string; details?: { reason?: string } };
    return e.details?.reason ?? e.code;
  }
  return "allowed";
}

describe("MCP foundation (integration)", function () {
  this.timeout(20000);
  let db: Firestore;

  before(async () => {
    await setupEmulator();
    db = getFirestore();
  });
  after(async () => {
    await teardownEmulator();
  });

  async function account(uid: string, roles: string[]): Promise<void> {
    await db.doc(`users/${uid}`).set({
      firstName: "Erika",
      lastName: "Muster",
      email: `${uid}@example.com`,
      permissions: {},
      roles,
      created: Timestamp.now(),
    });
    await createGoogleUser(uid);
  }

  beforeEach(async () => {
    await clearFirestore();
    const { users } = await getAuth().listUsers();
    await getAuth().deleteUsers(users.map((u) => u.uid));
    await account("admin1", ["admin"]);
    await account("member1", ["vereinsmitglied"]);
  });

  describe("capabilities", () => {
    it("gives the admin role everything", async () => {
      const access = await resolveAccount("admin1");
      expect(access.capabilities).to.deep.equal(CAPABILITIES);
      for (const capability of CAPABILITIES) {
        await requireCapability({ uid: "admin1", scopes: READ }, capability, TOUCHED);
      }
    });

    it("refuses anyone else, whatever their claims say", async () => {
      expect(await reasonOf(resolveAccount("member1"))).to.equal("account");
      expect(await reasonOf(resolveAccount("nobody"))).to.equal("account");
      expect(await reasonOf(resolveAccount(""))).to.equal("account");
      // The claim can lag behind the role.
      expect(await reasonOf(requirePageAccount(page("member1", { admin: true })))).to.equal(
        "permission-denied"
      );
    });

    it("stops with the next call once the role is gone", async () => {
      await resolveAccount("admin1");
      await db.doc("users/admin1").update({ roles: [] });
      expect(await reasonOf(resolveAccount("admin1"))).to.equal("account");
    });

    it("refuses an admin outside the allowed domains, for tools and pages", async () => {
      const before = process.env.MCP_ACCOUNT_DOMAINS;
      try {
        process.env.MCP_ACCOUNT_DOMAINS = "example.com";
        await resolveAccount("admin1");
        await requirePageAccount(page("admin1"));
        process.env.MCP_ACCOUNT_DOMAINS = "example.org";
        expect(await reasonOf(resolveAccount("admin1"))).to.equal("account");
        expect(
          await reasonOf(requireCapability({ uid: "admin1", scopes: READ }, "bills.read", TOUCHED))
        ).to.equal("account");
        expect(await reasonOf(requirePageAccount(page("admin1")))).to.equal("permission-denied");
      } finally {
        if (before === undefined) delete process.env.MCP_ACCOUNT_DOMAINS;
        else process.env.MCP_ACCOUNT_DOMAINS = before;
      }
    });

    it("stops a connection when the account's address is no longer Google's", async () => {
      await db.doc("users/admin1").update({ email: "new@example.com" });
      expect(await reasonOf(resolveAccount("admin1"))).to.equal("account");
    });

    it("refuses a disabled or missing sign-in", async () => {
      await getAuth().updateUser("admin1", { disabled: true });
      expect(await reasonOf(resolveAccount("admin1"))).to.equal("account");
      await getAuth().deleteUser("admin1");
      expect(await reasonOf(resolveAccount("admin1"))).to.equal("account");
    });

    it("takes only a Google session with the account's own address on a page", async () => {
      expect((await requirePageAccount(page("admin1"))).email).to.equal("admin1@example.com");
      // A login code signs in with a custom token.
      for (const sign_in_provider of ["custom", "phone", undefined]) {
        const code = page("admin1", { firebase: { sign_in_provider } });
        expect(await reasonOf(requirePageAccount(code))).to.equal("google-sign-in-required");
      }
      await db.doc("users/admin1").update({ email: "new@example.com" });
      expect(await reasonOf(requirePageAccount(page("admin1")))).to.equal("google-email-mismatch");
      await db.doc("users/admin1").update({ email: "admin1@example.com" });
      await getAuth().updateUser("admin1", { providersToUnlink: ["google.com"] });
      expect(await reasonOf(requirePageAccount(page("admin1")))).to.equal("google-email-mismatch");
    });

    it("refuses kiosk sessions, also of an admin", async () => {
      expect(await reasonOf(resolveAccount("tag:admin1:abc"))).to.equal("account");
      for (const claims of [{ actsAs: "admin1" }, { tagCheckout: true }]) {
        expect(await reasonOf(requirePageAccount(page("admin1", claims)))).to.equal(
          "permission-denied"
        );
      }
      expect(
        await reasonOf(requirePageAccount({ data: {} } as CallableRequest<unknown>))
      ).to.equal("unauthenticated");
    });

    it("grants no more than the approved scopes", async () => {
      expect(
        await reasonOf(
          requireCapability({ uid: "admin1", scopes: ["offline_access"] }, "bills.read", TOUCHED)
        )
      ).to.equal("scope");
    });

    it("refuses a capability the account lacks", async () => {
      expect(
        await reasonOf(
          (async () =>
            requirePageCapability({ uid: "x", capabilities: ["catalog.read"] }, "bills.read", TOUCHED))()
        )
      ).to.equal("permission-denied");
    });
  });

  /** A connected app with one of everything. */
  async function connect(uid: string, grantId: string, pickedUid = "member1"): Promise<void> {
    const c = mcpCollections(db);
    const userId = db.doc(`users/${uid}`);
    const grantRef = c.grants.doc(grantId);
    const sessionRef = c.sessions.doc(`${grantId}-s`);
    const now = Timestamp.now();
    const expiresAt = Timestamp.fromMillis(Date.now() + 60_000);
    await grantRef.set({
      userId,
      clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      redirectHost: "claude.ai",
      scopes: READ,
      resource: "https://mcp.example.test/mcp",
      created: now,
      lastUsedAt: null,
      revokedAt: null,
      expiresAt,
    });
    await c.tokens.doc(`${grantId}-t`).set({ kind: "access", userId, grantRef, usedAt: null, expiresAt });
    await c.authCodes.doc(`${grantId}-c`).set({
      userId,
      grantRef,
      clientId: "c",
      redirectUri: "r",
      codeChallenge: "x",
      usedAt: null,
      expiresAt,
    });
    await sessionRef.set({ userId, grantRef, key: "a2V5", created: now, expiresAt });
    await c.queries.doc(`${grantId}-q`).set({
      userId,
      grantRef,
      sessionRef,
      title: "t",
      definition: "{}",
      filledWith: db.doc(`users/${pickedUid}`),
      filledAt: now,
      created: now,
      expiresAt,
    });
    await c.pages
      .doc(`${grantId}-p`)
      .set({ userId, grantRef, sessionRef, title: "t", html: "x", queries: "{}", selection: null, created: now, expiresAt });
  }

  async function remaining(): Promise<string[]> {
    const snaps = await Promise.all(Object.values(mcpCollections(db)).map((c) => c.get()));
    return snaps.flatMap((s) => s.docs.map((d: { id: string }) => d.id)).sort();
  }

  const all = (grantId: string) =>
    ["", "-c", "-p", "-q", "-s", "-t"].map((suffix) => `${grantId}${suffix}`);

  it("ends one grant with its keys and tokens, and leaves the others", async () => {
    await connect("admin1", "g1");
    await connect("admin1", "g2");
    await revokeGrant(db, mcpCollections(db).grants.doc("g1"));
    expect(await remaining()).to.deep.equal(all("g2"));
    // Again, and for one that never existed: nothing to do.
    await revokeGrant(db, mcpCollections(db).grants.doc("g1"));
  });

  it("erasing an account removes its connections and queries that picked it", async () => {
    await account("admin2", ["admin"]);
    await connect("admin1", "g1", "admin1");
    await connect("admin2", "g2", "admin1");
    await connect("admin2", "g3");
    const erase = (dryRun: boolean) =>
      eraseSubject(
        { uid: "admin1" },
        { db, auth: getAuth(), salt: "test-salt", sink: new InMemorySink(), actorUid: "admin2" },
        { dryRun }
      );
    expect((await erase(true)).counts.mcp).to.equal(7);
    expect(await remaining()).to.have.length(18);
    await erase(false);
    expect(await remaining()).to.deep.equal(
      [...all("g2").filter((id) => id !== "g2-q"), ...all("g3")].sort()
    );
  });
});
