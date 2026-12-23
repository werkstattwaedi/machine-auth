// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Sign-in of the MCP server (ADR-0055), end to end: an OAuth client against
 * the real endpoints, a person whose ID token comes from the Auth emulator,
 * and every refusal in between.
 */

import { createHash, randomBytes } from "crypto";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { expect } from "chai";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import type { CallableRequest } from "firebase-functions/v2/https";
import request from "supertest";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import type { McpCallables } from "@oww/shared";
import { clearFirestore, setupEmulator, teardownEmulator } from "../emulator-helper";
import { createMcpApp } from "../../src/mcp/app";
import { MCP_CLIENTS } from "../../src/mcp/clients";
import { mcpConfigFrom } from "../../src/mcp/config";
import { mcpCollections } from "../../src/mcp/entities";
import { authenticateBearer } from "../../src/mcp/oauth/authenticate";
import { mcpOauthHandlers } from "../../src/mcp/oauth/page_handlers";
import {
  ACCESS_TTL_MS,
  CODE_TTL_MS,
  GRANT_TTL_MS,
  REFRESH_RETRY_MS,
  tokenHash,
} from "../../src/mcp/oauth/tokens";
import type { McpOauthMethod } from "../../src/mcp/types";

const ORIGIN = "https://mcp.example.test";
const CONFIG = mcpConfigFrom(ORIGIN)!;
const [CLAUDE, CLAUDE_CODE] = MCP_CLIENTS;
const ENV = [
  "MCP_ORIGIN",
  "MCP_RATE_LIMIT",
  "FUNCTIONS_EMULATOR",
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "RESEND_TEMPLATE_ENV",
];

type Claims = Record<string, unknown>;
type Tokens = { access_token: string; refresh_token: string; expires_in: number; scope: string };

describe("MCP OAuth (integration)", function () {
  this.timeout(30000);
  let db: Firestore;
  let savedEnv: Record<string, string | undefined>;

  before(async () => {
    // Not earlier: other test files set some of these when they load.
    savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
    await setupEmulator();
    db = getFirestore();
  });
  after(async () => {
    for (const name of ENV) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    await teardownEmulator();
  });

  /** Signs in at the Auth emulator and returns what the server would see. */
  async function signInWithGoogle(email: string): Promise<Claims> {
    const idToken = JSON.stringify({ sub: `google-${email}`, email, email_verified: true });
    const res = await fetch(
      `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/` +
        "accounts:signInWithIdp?key=fake",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          postBody: `id_token=${encodeURIComponent(idToken)}&providerId=google.com`,
          requestUri: "http://localhost",
          returnSecureToken: true,
        }),
      }
    );
    const body = (await res.json()) as { idToken: string };
    return (await getAuth().verifyIdToken(body.idToken)) as unknown as Claims;
  }

  async function account(uid: string, roles: string[]): Promise<Claims> {
    const email = `${uid}@example.com`;
    await db.doc(`users/${uid}`).set({
      firstName: "Erika",
      lastName: "Muster",
      email,
      permissions: {},
      roles,
      created: Timestamp.now(),
    });
    await getAuth().createUser({ uid, email, emailVerified: true });
    return signInWithGoogle(email);
  }

  let admin: Claims;

  beforeEach(async () => {
    await clearFirestore();
    const { users } = await getAuth().listUsers();
    await getAuth().deleteUsers(users.map((u) => u.uid));
    process.env.MCP_ORIGIN = ORIGIN;
    process.env.MCP_RATE_LIMIT = "10000";
    process.env.FUNCTIONS_EMULATOR = "true";
    admin = await account("admin1", ["admin"]);
  });

  function call<M extends McpOauthMethod>(
    method: M,
    data: McpCallables[M]["request"],
    claims: Claims = admin
  ): Promise<McpCallables[M]["response"]> {
    const request = { data, auth: { uid: claims.uid, token: claims } };
    return mcpOauthHandlers[method](request as unknown as CallableRequest<typeof data>);
  }

  async function refusal(p: Promise<unknown>): Promise<string> {
    try {
      await p;
    } catch (err) {
      const e = err as { code: string; details?: { reason?: string } };
      return e.details?.reason ?? e.code;
    }
    return "allowed";
  }

  // --- The app's side -------------------------------------------------------

  interface App {
    clientId: string;
    redirectUri: string;
    verifier: string;
    state: string;
  }

  function claude(change: Partial<App> = {}): App {
    return {
      clientId: CLAUDE.clientId,
      redirectUri: CLAUDE.redirectUris[0],
      verifier: randomBytes(32).toString("base64url"),
      state: "client-state",
      ...change,
    };
  }

  async function authorize(app: App, scope = "read offline_access"): Promise<string> {
    const res = await request(createMcpApp())
      .get("/oauth/authorize")
      .query({
        response_type: "code",
        client_id: app.clientId,
        redirect_uri: app.redirectUri,
        state: app.state,
        code_challenge: createHash("sha256").update(app.verifier).digest("base64url"),
        code_challenge_method: "S256",
        resource: CONFIG.resource,
        scope,
      });
    expect(res.status).to.equal(302);
    const match = /^https:\/\/mcp\.example\.test\/connect\/([^/]+)$/.exec(res.headers.location);
    expect(match, res.headers.location).to.not.equal(null);
    return match![1];
  }

  async function approvedCode(app: App, scope?: string, claims?: Claims): Promise<string> {
    const requestId = await authorize(app, scope);
    const { redirectUrl } = await call("mcpApproveAuthRequest", { requestId }, claims);
    return new URL(redirectUrl).searchParams.get("code")!;
  }

  function post(path: string, body: Record<string, string>): request.Test {
    return request(createMcpApp()).post(path).type("form").send(body);
  }

  function exchange(app: App, code: string, change: Record<string, string> = {}): request.Test {
    return post("/oauth/token", {
      grant_type: "authorization_code",
      client_id: app.clientId,
      redirect_uri: app.redirectUri,
      code_verifier: app.verifier,
      resource: CONFIG.resource,
      code,
      ...change,
    });
  }

  function refresh(token: string, change: Record<string, string> = {}): request.Test {
    return post("/oauth/token", {
      grant_type: "refresh_token",
      client_id: CLAUDE.clientId,
      resource: CONFIG.resource,
      refresh_token: token,
      ...change,
    });
  }

  async function connect(app = claude(), claims?: Claims): Promise<Tokens> {
    const res = await exchange(app, await approvedCode(app, undefined, claims));
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    return res.body as Tokens;
  }

  function expectInvalidGrant(res: request.Response): void {
    expect(res.status).to.equal(400);
    expect(res.body.error).to.equal("invalid_grant");
  }

  const principal = (token: string) => authenticateBearer(`Bearer ${token}`, CONFIG);
  const c = () => mcpCollections(db);

  async function onlyGrant() {
    const snap = await c().grants.get();
    expect(snap.size).to.equal(1);
    return snap.docs[0];
  }

  async function counts(): Promise<Record<string, number>> {
    const [grants, tokens, codes] = await Promise.all([
      c().grants.get(),
      c().tokens.get(),
      c().authCodes.get(),
    ]);
    return { grants: grants.size, tokens: tokens.size, codes: codes.size };
  }

  const ago = (ms: number) => Timestamp.fromMillis(Date.now() - ms);

  // --- Tests ----------------------------------------------------------------

  it("connects the way Claude's own client library does it", async () => {
    let server: Server | undefined;
    try {
      server = await new Promise<Server>((resolve) => {
        const s = createMcpApp().listen(0, "127.0.0.1", () => resolve(s));
      });
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      process.env.MCP_ORIGIN = origin;
      const seen: { url?: URL; verifier?: string; tokens?: unknown; client?: unknown } = {};
      const provider = {
        redirectUrl: CLAUDE.redirectUris[0],
        clientMetadataUrl: CLAUDE.clientId,
        // The part of Claude's published document that shapes the request.
        clientMetadata: {
          redirect_uris: [CLAUDE.redirectUris[0]],
          client_name: "Claude",
          grant_types: ["authorization_code", "refresh_token"],
        },
        state: () => "xyz",
        clientInformation: () => seen.client,
        saveClientInformation: (info: unknown) => void (seen.client = info),
        tokens: () => seen.tokens,
        saveTokens: (tokens: unknown) => void (seen.tokens = tokens),
        redirectToAuthorization: (url: URL) => void (seen.url = url),
        saveCodeVerifier: (v: string) => void (seen.verifier = v),
        codeVerifier: () => seen.verifier!,
      } as unknown as OAuthClientProvider;
      const transport = () =>
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: provider });

      const first = transport();
      let error: unknown;
      await new Client({ name: "test", version: "1" }).connect(first).catch((e) => (error = e));
      expect(error, String(error)).to.be.instanceOf(UnauthorizedError);
      expect(seen.url?.origin).to.equal(origin);
      expect(seen.url?.searchParams.get("scope")).to.equal("read offline_access");

      const opened = await fetch(seen.url!, { redirect: "manual" });
      const requestId = opened.headers.get("location")!.split("/").pop()!;
      const { redirectUrl } = await call("mcpApproveAuthRequest", { requestId });
      await first.finishAuth(new URL(redirectUrl).searchParams);
      expect(seen.tokens).to.have.property("refresh_token");

      const client = new Client({ name: "test", version: "1" });
      await client.connect(transport());
      expect(client.getServerVersion()?.name).to.equal("oww-werkstatt");
      await client.close();
    } finally {
      await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
    }
  });

  it("issues tokens bound to account, client and environment", async () => {
    const app = claude();
    const requestId = await authorize(app);
    expect(await call("mcpGetAuthRequest", { requestId })).to.deep.include({
      requestId,
      clientName: "Claude",
      redirectHost: "claude.ai",
      redirectIsLocal: false,
      scopes: ["read", "offline_access"],
      resource: CONFIG.resource,
    });

    const { redirectUrl } = await call("mcpApproveAuthRequest", { requestId });
    const back = new URL(redirectUrl);
    expect(`${back.origin}${back.pathname}`).to.equal(app.redirectUri);
    expect(back.searchParams.get("state")).to.equal(app.state);
    expect(back.searchParams.get("iss")).to.equal(ORIGIN);

    const res = await exchange(app, back.searchParams.get("code")!);
    expect(res.status).to.equal(200);
    expect(res.headers["cache-control"]).to.equal("no-store");
    const tokens = res.body as Tokens;
    expect(tokens).to.include({ token_type: "Bearer", scope: "read offline_access" });
    expect(tokens.expires_in).to.be.within(ACCESS_TTL_MS / 1000 - 5, ACCESS_TTL_MS / 1000);

    const grant = await onlyGrant();
    expect(await principal(tokens.access_token)).to.deep.equal({
      uid: "admin1",
      clientId: CLAUDE.clientId,
      grantId: grant.id,
      scopes: ["read", "offline_access"],
    });
    expect(grant.data().expiresAt.toMillis() - grant.data().created.toMillis()).to.equal(
      GRANT_TTL_MS
    );
    // Nothing usable is stored: neither as an id nor as a value.
    const stored = await Promise.all([c().tokens.get(), c().authCodes.get(), c().grants.get()]);
    const dump = JSON.stringify(stored.flatMap((s) => s.docs.map((d) => [d.id, d.data()])));
    for (const secret of [
      tokens.access_token,
      tokens.refresh_token,
      back.searchParams.get("code")!,
    ]) {
      expect(dump).to.not.contain(secret);
    }
  });

  it("gives no refresh token unless it was asked for", async () => {
    const app = claude();
    const res = await exchange(app, await approvedCode(app, "read"));
    expect(res.body.scope).to.equal("read");
    expect(res.body).to.not.have.property("refresh_token");
  });

  it("lets Claude Code use any local port, but the same one throughout", async () => {
    const app = claude({
      clientId: CLAUDE_CODE.clientId,
      redirectUri: "http://localhost:3118/callback",
    });
    expect(await call("mcpGetAuthRequest", { requestId: await authorize(app) })).to.deep.include({
      clientName: "Claude Code",
      redirectHost: "localhost:3118",
      redirectIsLocal: true,
    });
    const code = await approvedCode(app);
    expectInvalidGrant(
      await exchange(app, code, { redirect_uri: "http://localhost:3119/callback" })
    );
    expect((await exchange(app, code)).status).to.equal(200);
  });

  describe("approval", () => {
    let requestId: string;
    beforeEach(async () => {
      requestId = await authorize(claude());
    });
    const approve = (claims: Claims) =>
      refusal(call("mcpApproveAuthRequest", { requestId }, claims));

    afterEach(async () => {
      // Every refusal below leaves the request open and grants nothing.
      expect((await counts()).grants).to.equal(0);
      expect((await c().authRequests.doc(requestId).get()).data()?.answeredAt).to.equal(null);
    });

    it("needs a sign-in with Google, and a recent one", async () => {
      // What signing in with a login code produces.
      const code = { ...admin, firebase: { sign_in_provider: "custom", identities: {} } };
      expect(await approve(code)).to.equal("google-sign-in-required");
      const old = { ...admin, auth_time: Math.floor(Date.now() / 1000) - 3600 };
      expect(await approve(old)).to.equal("google-sign-in-required");
    });

    it("needs the Google address to be the account's", async () => {
      await getAuth().updateUser("admin1", { providersToUnlink: ["google.com"] });
      expect(await approve(admin)).to.equal("google-email-mismatch");
      await getAuth().updateUser("admin1", {
        providerToLink: { providerId: "google.com", uid: "g-other", email: "other@gmail.example" },
      });
      expect(await approve(admin)).to.equal("google-email-mismatch");
    });

    it("needs an account with rights, and no kiosk session", async () => {
      const member = await account("member1", ["vereinsmitglied"]);
      expect(await approve(member)).to.equal("permission-denied");
      expect(await approve({ ...admin, actsAs: "admin1" })).to.equal("permission-denied");
      expect(await approve({ ...admin, tagCheckout: true })).to.equal("permission-denied");
      expect(await approve({ ...admin, uid: "tag:admin1:x" })).to.equal("permission-denied");
      for (const method of ["mcpGetAuthRequest", "mcpDenyAuthRequest"] as const) {
        expect(await refusal(call(method, { requestId }, member))).to.equal("permission-denied");
      }
    });

    it("refuses a request made to another environment", async () => {
      process.env.MCP_ORIGIN = "https://mcp.other.test";
      expect(await approve(admin)).to.equal("expired");
      // Switched off; the emulator would fall back to local addresses.
      process.env.MCP_ORIGIN = "";
      delete process.env.FUNCTIONS_EMULATOR;
      expect(await approve(admin)).to.equal("failed-precondition");
    });

    it("refuses an expired or unknown request", async () => {
      await c()
        .authRequests.doc(requestId)
        .update({ expiresAt: ago(1000) });
      expect(await approve(admin)).to.equal("expired");
      expect(await refusal(call("mcpGetAuthRequest", { requestId }))).to.equal("expired");
      expect(await refusal(call("mcpDenyAuthRequest", { requestId }))).to.equal("expired");
      expect(await refusal(call("mcpGetAuthRequest", { requestId: "nope" }))).to.equal("expired");
      expect(await refusal(call("mcpGetAuthRequest", { requestId: "a/b" }))).to.equal("expired");
    });
  });

  it("answers a request once, also when asked twice at the same time", async () => {
    const requestId = await authorize(claude());
    const answers = await Promise.all([
      refusal(call("mcpApproveAuthRequest", { requestId })),
      refusal(call("mcpApproveAuthRequest", { requestId })),
      refusal(call("mcpDenyAuthRequest", { requestId })),
    ]);
    expect(answers.sort()).to.deep.equal(["allowed", "expired", "expired"]);
  });

  it("tells the app about a refusal and grants nothing", async () => {
    const requestId = await authorize(claude());
    const { redirectUrl } = await call("mcpDenyAuthRequest", { requestId });
    const params = new URL(redirectUrl).searchParams;
    expect(Object.fromEntries(params)).to.deep.equal({
      error: "access_denied",
      state: "client-state",
      iss: ORIGIN,
    });
    expect((await counts()).grants).to.equal(0);
  });

  describe("approval mail", () => {
    const realFetch = globalThis.fetch;
    const sent: { to: string; template: { id: string; variables: Record<string, string> } }[] = [];
    let resendStatus: number;

    // Only the mail provider's own API is replaced.
    beforeEach(() => {
      sent.length = 0;
      resendStatus = 200;
      delete process.env.FUNCTIONS_EMULATOR;
      process.env.RESEND_API_KEY = "re_test";
      process.env.RESEND_FROM_EMAIL = "ci@test.localhost";
      process.env.RESEND_TEMPLATE_ENV = "test";
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url).origin !== "https://api.resend.com") return realFetch(input, init);
        sent.push(JSON.parse(String(init?.body)));
        const body =
          resendStatus === 200 ? { id: "m1" } : { name: "internal_server_error", message: "x" };
        return new Response(JSON.stringify(body), { status: resendStatus });
      }) as typeof fetch;
    });
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    it("tells the account holder where the access went", async () => {
      await approvedCode(claude());
      expect(sent).to.have.length(1);
      expect(sent[0].to).to.equal("admin1@example.com");
      expect(sent[0].template.id).to.equal("test-mcp-connected");
      expect(sent[0].template.variables).to.include({
        CLIENT_NAME: "Claude",
        REDIRECT_HOST: "claude.ai",
        CONNECTIONS_LINK: `${ORIGIN}/connections`,
      });
      expect(sent[0].template.variables.CONNECTED_AT).to.match(/^\d+\. \S+ \d{4}, \d\d:\d\d$/);
    });

    it("does not undo the approval when it fails", async () => {
      resendStatus = 500;
      await connect();
      expect(sent).to.have.length(1);
    });
  });

  describe("code", () => {
    it("is bound to verifier, client, address and resource", async () => {
      const app = claude();
      const code = await approvedCode(app);
      const changes: Record<string, string>[] = [
        { code_verifier: randomBytes(32).toString("base64url") },
        { client_id: CLAUDE_CODE.clientId },
        { redirect_uri: "https://claude.ai/other" },
        { code: "unknown" },
      ];
      for (const change of changes) {
        expectInvalidGrant(await exchange(app, code, change));
      }
      process.env.MCP_ORIGIN = "https://mcp.other.test";
      expectInvalidGrant(await exchange(app, code, { resource: "https://mcp.other.test/mcp" }));
      process.env.MCP_ORIGIN = ORIGIN;
      // None of these used it up.
      expect((await exchange(app, code)).status).to.equal(200);
    });

    it("lives one minute, whether or not it was deleted by then", async () => {
      const app = claude();
      const code = await approvedCode(app);
      const ref = c().authCodes.doc(tokenHash(code));
      const { expiresAt } = (await ref.get()).data()!;
      expect(expiresAt.toMillis() - Date.now()).to.be.within(CODE_TTL_MS - 5000, CODE_TTL_MS);
      await ref.update({ expiresAt: ago(1) });
      expectInvalidGrant(await exchange(app, code));
      // An approval nobody collected is no connection.
      await (await onlyGrant()).ref.update({ expiresAt: ago(1) });
      expect((await call("mcpListConnections", {})).connections).to.deep.equal([]);
    });

    it("used twice ends the connection it led to", async () => {
      const app = claude();
      const code = await approvedCode(app);
      const { access_token } = (await exchange(app, code)).body as Tokens;
      expect(await principal(access_token)).to.not.equal(null);
      expectInvalidGrant(await exchange(app, code));
      expect(await principal(access_token)).to.equal(null);
      expect(await counts()).to.deep.equal({ grants: 0, tokens: 0, codes: 0 });
    });

    it("used twice at once gives one answer at most, and no connection", async () => {
      const app = claude();
      const code = await approvedCode(app);
      const results = await Promise.all([exchange(app, code), exchange(app, code)]);
      expect(results.map((r) => r.status).sort()).to.deep.equal([200, 400]);
      expect((await counts()).grants).to.equal(0);
    });

    it("is worth nothing once the account lost its rights", async () => {
      const app = claude();
      const code = await approvedCode(app);
      await db.doc("users/admin1").update({ roles: [] });
      expectInvalidGrant(await exchange(app, code));
    });
  });

  describe("access token", () => {
    it("is refused when expired, foreign, misplaced or malformed", async () => {
      const { access_token, refresh_token } = await connect();
      expect(await principal(refresh_token)).to.equal(null);
      for (const header of [
        undefined,
        "",
        access_token,
        `Basic ${access_token}`,
        "Bearer ",
        "Bearer a b",
      ]) {
        expect(await authenticateBearer(header, CONFIG), String(header)).to.equal(null);
      }
      const other = mcpConfigFrom("https://mcp.other.test")!;
      expect(await authenticateBearer(`Bearer ${access_token}`, other)).to.equal(null);
      const res = await request(createMcpApp())
        .post("/mcp")
        .auth("nope".repeat(10), { type: "bearer" });
      expect(res.status).to.equal(401);
      expect(res.headers["www-authenticate"]).to.contain('error="invalid_token"');

      await c()
        .tokens.doc(tokenHash(access_token))
        .update({ expiresAt: ago(1) });
      expect(await principal(access_token)).to.equal(null);
    });

    it("ends with its connection", async () => {
      const { access_token } = await connect();
      const grant = await onlyGrant();
      await grant.ref.update({ expiresAt: ago(1) });
      expect(await principal(access_token)).to.equal(null);
      await grant.ref.update({ expiresAt: grant.data().expiresAt, revokedAt: Timestamp.now() });
      expect(await principal(access_token)).to.equal(null);
    });
  });

  describe("refresh token", () => {
    it("is replaced each time without extending the 30 days", async () => {
      const first = await connect();
      const end = (await onlyGrant()).data().expiresAt.toMillis();
      const res = await refresh(first.refresh_token);
      expect(res.status).to.equal(200);
      expect(res.headers["cache-control"]).to.equal("no-store");
      const second = res.body as Tokens;
      expect(second.refresh_token).to.not.equal(first.refresh_token);
      expect(await principal(second.access_token)).to.not.equal(null);
      const third = (await refresh(second.refresh_token)).body as Tokens;
      expect((await onlyGrant()).data().expiresAt.toMillis()).to.equal(end);
      const stored = await c().tokens.doc(tokenHash(third.refresh_token)).get();
      expect(stored.data()?.expiresAt.toMillis()).to.equal(end);
    });

    it("stops 30 days after the approval, and access with it", async () => {
      const { refresh_token } = await connect();
      const grant = await onlyGrant();
      await grant.ref.update({ expiresAt: Timestamp.fromMillis(Date.now() + 60_000) });
      const last = (await refresh(refresh_token)).body as Tokens;
      expect(last.expires_in).to.be.at.most(60);
      await grant.ref.update({ expiresAt: ago(1) });
      expectInvalidGrant(await refresh(last.refresh_token));
    });

    it("gives parallel and repeated requests the same next token", async () => {
      const { refresh_token } = await connect();
      const results = await Promise.all([1, 2, 3, 4].map(() => refresh(refresh_token)));
      expect(results.map((r) => r.status)).to.deep.equal([200, 200, 200, 200]);
      const next = new Set(results.map((r) => (r.body as Tokens).refresh_token));
      expect(next.size).to.equal(1);
      for (const r of results) {
        expect(await principal((r.body as Tokens).access_token)).to.not.equal(null);
      }
      // The answer was lost: the app asks again and carries on from there.
      expect((await refresh(refresh_token)).body.refresh_token).to.equal([...next][0]);
      expect((await refresh([...next][0])).status).to.equal(200);
    });

    it("used again later ends the connection", async () => {
      const first = await connect();
      const second = (await refresh(first.refresh_token)).body as Tokens;
      await c()
        .tokens.doc(tokenHash(first.refresh_token))
        .update({ usedAt: ago(REFRESH_RETRY_MS + 1000) });
      expectInvalidGrant(await refresh(first.refresh_token));
      expect(await principal(second.access_token)).to.equal(null);
      expectInvalidGrant(await refresh(second.refresh_token));
      expect(await counts()).to.deep.equal({ grants: 0, tokens: 0, codes: 0 });
    });

    it("used again after its successor ends the connection at once", async () => {
      const first = await connect();
      const second = (await refresh(first.refresh_token)).body as Tokens;
      expect((await refresh(second.refresh_token)).status).to.equal(200);
      expectInvalidGrant(await refresh(first.refresh_token));
      expect((await counts()).grants).to.equal(0);
    });

    it("is bound to client and account", async () => {
      const { access_token, refresh_token } = await connect();
      expectInvalidGrant(await refresh(refresh_token, { client_id: CLAUDE_CODE.clientId }));
      expectInvalidGrant(await refresh(access_token));
      await getAuth().updateUser("admin1", { disabled: true });
      expectInvalidGrant(await refresh(refresh_token));
      await getAuth().updateUser("admin1", { disabled: false });
      expect((await refresh(refresh_token)).status).to.equal(200);
    });
  });

  it("revokes at the app's request", async () => {
    const client_id = CLAUDE.clientId;
    const { access_token, refresh_token } = await connect();
    expect((await post("/oauth/revoke", { client_id, token: "unknown" })).status).to.equal(200);
    expect((await post("/oauth/revoke", { client_id: "x", token: access_token })).status).to.equal(
      401
    );
    expectInvalidGrant(
      await post("/oauth/revoke", { client_id: CLAUDE_CODE.clientId, token: refresh_token })
    );
    expect((await post("/oauth/revoke", { client_id, token: access_token })).status).to.equal(200);
    expect(await principal(access_token)).to.equal(null);
    const next = (await refresh(refresh_token)).body as Tokens;
    await post("/oauth/revoke", { client_id, token: next.refresh_token });
    expect(await counts()).to.deep.equal({ grants: 0, tokens: 0, codes: 0 });
  });

  it("leaves nothing usable when a renewal meets a disconnect", async () => {
    const { refresh_token } = await connect();
    const grantId = (await onlyGrant()).id;
    const [res] = await Promise.all([refresh(refresh_token), call("mcpDisconnect", { grantId })]);
    if (res.status === 200) {
      const { access_token, refresh_token: next } = res.body as Tokens;
      expect(await principal(access_token)).to.equal(null);
      expectInvalidGrant(await refresh(next));
    } else {
      expectInvalidGrant(res);
    }
    expect((await counts()).grants).to.equal(0);
  });

  it("lists and disconnects only one's own apps, keys included", async () => {
    const mine = await connect();
    const grant = await onlyGrant();
    const { connections } = await call("mcpListConnections", {});
    expect(connections).to.have.length(1);
    expect(connections[0]).to.include({
      grantId: grant.id,
      clientName: "Claude",
      redirectHost: "claude.ai",
      createdAtMs: grant.data().created.toMillis(),
      expiresAtMs: grant.data().expiresAt.toMillis(),
    });
    expect(connections[0].lastUsedAtMs).to.be.a("number");

    const session = await c().sessions.add({
      userId: db.doc("users/admin1"),
      grantRef: grant.ref,
      key: "a2V5",
      created: Timestamp.now(),
      expiresAt: grant.data().expiresAt,
    });

    const admin2 = await account("admin2", ["admin"]);
    expect((await call("mcpListConnections", {}, admin2)).connections).to.deep.equal([]);
    expect(await refusal(call("mcpDisconnect", { grantId: grant.id }, admin2))).to.equal("expired");
    const kiosk = { ...admin, actsAs: "admin1" };
    expect(await refusal(call("mcpListConnections", {}, kiosk))).to.equal("permission-denied");
    expect(await refusal(call("mcpDisconnect", { grantId: grant.id }, kiosk))).to.equal(
      "permission-denied"
    );
    expect(await principal(mine.access_token)).to.not.equal(null);

    expect(await call("mcpDisconnect", { grantId: grant.id })).to.deep.equal({ ok: true });
    expect(await principal(mine.access_token)).to.equal(null);
    expectInvalidGrant(await refresh(mine.refresh_token));
    expect((await session.get()).exists).to.equal(false);
    expect((await call("mcpListConnections", {})).connections).to.deep.equal([]);
    expect(await refusal(call("mcpDisconnect", { grantId: grant.id }))).to.equal("expired");
  });

  it("limits each account by itself, because all of claude.ai shares an address", async () => {
    const one = await connect();
    const two = await connect(claude(), await account("admin2", ["admin"]));
    process.env.MCP_RATE_LIMIT = "2";
    const app = createMcpApp();
    const ask = (token: string) =>
      request(app)
        .post("/mcp")
        .set("X-Forwarded-For", "192.0.2.1")
        .set("Authorization", `Bearer ${token}`)
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    expect((await ask(one.access_token)).status).to.not.equal(429);
    expect((await ask(one.access_token)).status).to.not.equal(429);
    const refused = await ask(one.access_token);
    expect(refused.status).to.equal(429);
    expect(Number(refused.headers["retry-after"])).to.be.within(1, 60);
    expect((await ask(two.access_token)).status).to.not.equal(429);

    // Calls without a valid token meet the wide limit of the address.
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++) statuses.push((await ask("x".repeat(30))).status);
    expect(statuses[0]).to.equal(401);
    expect(statuses[statuses.length - 1]).to.equal(429);
  });
});
