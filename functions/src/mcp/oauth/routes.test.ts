// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** What the endpoints refuse or answer without touching the database. */

import { expect } from "chai";
import request from "supertest";
import { createMcpApp } from "../app";
import { MCP_CLIENTS } from "../clients";

const ORIGIN = "https://mcp.example.test";
const [CLAUDE] = MCP_CLIENTS;
const REDIRECT = CLAUDE.redirectUris[0];

const AUTHORIZE = {
  response_type: "code",
  client_id: CLAUDE.clientId,
  redirect_uri: REDIRECT,
  state: "s t&ate",
  code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  code_challenge_method: "S256",
  resource: `${ORIGIN}/mcp`,
  scope: "read offline_access",
};

describe("MCP OAuth routes", () => {
  const saved = { ...process.env };
  before(() => {
    process.env.MCP_ORIGIN = ORIGIN;
  });
  after(() => {
    for (const name of ["MCP_ORIGIN", "MCP_RATE_LIMIT"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it("publishes the discovery documents Claude needs", async () => {
    const app = createMcpApp();
    for (const suffix of ["", "/mcp"]) {
      const res = await request(app)
        .get(`/.well-known/oauth-protected-resource${suffix}`)
        .set("Host", "evil.example");
      expect(res.status).to.equal(200);
      expect(res.body.resource).to.equal(`${ORIGIN}/mcp`);
      expect(res.body.authorization_servers).to.deep.equal([ORIGIN]);
    }
    const { body } = await request(app).get("/.well-known/oauth-authorization-server");
    expect(body).to.include({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    expect(body).to.not.have.property("registration_endpoint");
    expect(body.token_endpoint_auth_methods_supported).to.deep.equal(["none"]);
    expect(body.code_challenge_methods_supported).to.deep.equal(["S256"]);
    expect(body.scopes_supported).to.include("offline_access");
  });

  it("sends the browser nowhere for an unknown client or address", async () => {
    const wrong: Record<string, string>[] = [
      { client_id: "https://evil.example/client" },
      { redirect_uri: "https://evil.example/cb" },
      { redirect_uri: `${REDIRECT}/` },
      { redirect_uri: `${REDIRECT}?x=1` },
      { redirect_uri: "https://claude.ai:8443/api/mcp/auth_callback" },
      // Claude Code's address belongs to Claude Code.
      { redirect_uri: "http://localhost:3118/callback" },
    ];
    for (const change of wrong) {
      const res = await request(createMcpApp())
        .get("/oauth/authorize")
        .query({ ...AUTHORIZE, ...change });
      expect(res.status, JSON.stringify(change)).to.equal(400);
      expect(res.headers).to.not.have.property("location");
    }
  });

  it("returns every other mistake to the app, with state and iss", async () => {
    const wrong: [Record<string, string | string[]>, string][] = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: "" }, "invalid_request"],
      [{ resource: "https://mcp.other.test/mcp" }, "invalid_target"],
      [{ resource: [`${ORIGIN}/mcp`, "https://mcp.other.test/mcp"] }, "invalid_request"],
      [{ scope: "write" }, "invalid_scope"],
      [{ scope: "offline_access" }, "invalid_scope"],
    ];
    for (const [change, error] of wrong) {
      const res = await request(createMcpApp())
        .get("/oauth/authorize")
        .query({ ...AUTHORIZE, ...change });
      expect(res.status).to.equal(302);
      const url = new URL(res.headers.location);
      expect(`${url.origin}${url.pathname}`).to.equal(REDIRECT);
      expect(url.searchParams.get("error"), JSON.stringify(change)).to.equal(error);
      expect(url.searchParams.get("state")).to.equal(AUTHORIZE.state);
      expect(url.searchParams.get("iss")).to.equal(ORIGIN);
    }
  });

  it("refuses a token request it cannot use", async () => {
    const code = {
      grant_type: "authorization_code",
      client_id: CLAUDE.clientId,
      code: "c",
      code_verifier: "v",
    };
    const wrong: [Record<string, string>, number, string][] = [
      [{}, 400, "invalid_request"],
      [{ ...code, client_id: "https://evil.example/client" }, 401, "invalid_client"],
      [{ ...code, grant_type: "client_credentials" }, 400, "unsupported_grant_type"],
      [{ ...code, resource: "https://mcp.other.test/mcp" }, 400, "invalid_target"],
      [{ ...code, code_verifier: "" }, 400, "invalid_request"],
      [{ grant_type: "refresh_token", client_id: CLAUDE.clientId }, 400, "invalid_request"],
    ];
    for (const [body, status, error] of wrong) {
      const res = await request(createMcpApp()).post("/oauth/token").type("form").send(body);
      expect(res.status, error).to.equal(status);
      expect(res.body.error).to.equal(error);
      expect(res.headers["cache-control"]).to.equal("no-store");
    }
  });

  it("limits how often one address may ask", async () => {
    process.env.MCP_RATE_LIMIT = "2";
    const app = createMcpApp();
    const ask = (ip: string) =>
      request(app).post("/oauth/token").set("X-Forwarded-For", ip).type("form").send({});
    expect((await ask("192.0.2.1")).status).to.equal(400);
    expect((await ask("192.0.2.1")).status).to.equal(400);
    expect((await ask("192.0.2.1")).status).to.equal(429);
    expect((await ask("192.0.2.2")).status).to.equal(400);
    delete process.env.MCP_RATE_LIMIT;
  });

  it("counts callers apart who arrive through the same proxy", async () => {
    process.env.MCP_RATE_LIMIT = "2";
    const app = createMcpApp();
    const ask = (chain: string) =>
      request(app).post("/oauth/token").set("X-Forwarded-For", chain).type("form").send({});
    const proxy = "198.51.100.1";
    await ask(`192.0.2.1, ${proxy}`);
    await ask(`192.0.2.1, ${proxy}`);
    expect((await ask(`192.0.2.1, ${proxy}`)).status).to.equal(429);
    expect((await ask(`192.0.2.2, ${proxy}`)).status).to.equal(400);
    // What was refused doesn't use up the limit they share.
    for (let i = 0; i < 25; i++) await ask(`192.0.2.1, ${proxy}`);
    expect((await ask(`192.0.2.3, ${proxy}`)).status).to.equal(400);
    // Pretending to be the other caller doesn't touch their count.
    for (let i = 0; i < 3; i++) await ask(`192.0.2.2, 203.0.113.9, ${proxy}`);
    expect((await ask(`192.0.2.2, ${proxy}`)).status).to.equal(400);
    delete process.env.MCP_RATE_LIMIT;
  });

  it("bounds a caller who makes up a new chain each time", async () => {
    process.env.MCP_RATE_LIMIT = "2";
    const app = createMcpApp();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const res = await request(app)
        .post("/oauth/token")
        .set("X-Forwarded-For", `10.0.0.${i}, 203.0.113.9`)
        .type("form")
        .send({});
      statuses.push(res.status);
    }
    expect(statuses[19]).to.equal(400);
    expect(statuses[20]).to.equal(429);
    delete process.env.MCP_RATE_LIMIT;
  });
});
