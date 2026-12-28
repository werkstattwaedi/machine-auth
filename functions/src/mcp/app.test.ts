// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import type { AddressInfo } from "net";
import type { Server } from "http";
import express from "express";
import request from "supertest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpApp, networkOf } from "./app";
import { isAccountDomainAllowed, mcpConfigFrom } from "./config";

const ORIGIN = "https://mcp.example.test";

function configure(origin: string): void {
  process.env.MCP_ORIGIN = origin;
}

describe("MCP app", () => {
  const before = process.env.MCP_ORIGIN;
  after(() => {
    if (before === undefined) delete process.env.MCP_ORIGIN;
    else process.env.MCP_ORIGIN = before;
  });

  it("is off everywhere until it is configured", async () => {
    configure("");
    for (const path of ["/mcp", "/oauth/token", "/.well-known/oauth-protected-resource"]) {
      const res = await request(createMcpApp()).get(path);
      expect(res.status, path).to.equal(503);
      expect(res.body.error).to.equal("temporarily_unavailable");
    }
  });

  it("asks a caller without a token to sign in, at the configured address", async () => {
    configure(ORIGIN);
    const res = await request(createMcpApp())
      .post("/mcp")
      .set("Host", "evil.example")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).to.equal(401);
    expect(res.headers["www-authenticate"]).to.equal(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="read"`
    );
    expect(res.headers["cache-control"]).to.equal("no-store");
  });

  it("names a refused token as invalid", async () => {
    configure(ORIGIN);
    const res = await request(createMcpApp()).post("/mcp").set("Authorization", "Bearer nope");
    expect(res.status).to.equal(401);
    expect(res.headers["www-authenticate"]).to.contain('error="invalid_token"');
  });

  it("answers a broken body with 400 and an unknown path with 404", async () => {
    configure(ORIGIN);
    const broken = await request(createMcpApp())
      .post("/mcp")
      .set("Content-Type", "application/json")
      .send("{");
    expect(broken.status).to.equal(400);
    expect((await request(createMcpApp()).get("/nothing")).status).to.equal(404);
  });
});

describe("networkOf", () => {
  it("takes an IPv6 /64 as one and leaves IPv4 alone", () => {
    expect(networkOf("2001:db8:0:1::5")).to.equal("2001:db8:0:1");
    expect(networkOf("2001:0db8:0000:0001:a:b:c:d")).to.equal("2001:db8:0:1");
    expect(networkOf("::1")).to.equal("0:0:0:0");
    expect(networkOf("192.0.2.1")).to.equal("192.0.2.1");
    expect(networkOf("::ffff:192.0.2.1")).to.equal("::ffff:192.0.2.1");
  });
});

describe("isAccountDomainAllowed", () => {
  it("lets everybody in without a list", () => {
    expect(isAccountDomainAllowed("a@gmail.example", "")).to.equal(true);
    expect(isAccountDomainAllowed(undefined, " ")).to.equal(true);
  });

  it("matches the domain exactly", () => {
    const domains = "example.test, Other.test";
    for (const email of ["a@example.test", "a@EXAMPLE.test", "a@other.test"]) {
      expect(isAccountDomainAllowed(email, domains), email).to.equal(true);
    }
    for (const email of [
      "a@sub.example.test",
      "a@notexample.test",
      "a@example.test.evil",
      "a@example.test@evil.test",
      "",
      null,
      undefined,
    ]) {
      expect(isAccountDomainAllowed(email, domains), String(email)).to.equal(false);
    }
  });

  it("admits nobody when the list has no usable entry", () => {
    for (const email of ["a@example.test", "", "a@"]) {
      expect(isAccountDomainAllowed(email, ","), email).to.equal(false);
    }
  });
});

describe("mcpConfigFrom", () => {
  it("derives every address from the origin", () => {
    expect(mcpConfigFrom(`${ORIGIN}/`)).to.deep.equal({
      origin: ORIGIN,
      resource: `${ORIGIN}/mcp`,
    });
    expect(mcpConfigFrom("http://localhost:5056")?.origin).to.equal("http://localhost:5056");
  });

  it("stays off for anything but an https origin", () => {
    for (const origin of ["mcp.example.test", "http://mcp.example.test", `${ORIGIN}/mcp`]) {
      expect(mcpConfigFrom(origin), origin).to.equal(null);
    }
  });
});

describe("MCP protocol", () => {
  let server: Server;
  let url: URL;

  // The real endpoint behind a signed-in caller.
  before(async () => {
    const { serveMcp } = await import("./server.js");
    const app = express();
    app.use(express.json());
    app.all("/mcp", (req, res, next) => {
      serveMcp(req, res, {
        principal: { uid: "u1", clientId: "c1", grantId: "g1", scopes: ["read"] },
        config: mcpConfigFrom(ORIGIN)!,
      }).catch(next);
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  for (const [name, mode, version] of [
    ["the current version", { pin: "2026-07-28" }, "2026-07-28"],
    ["the older handshake", "legacy", "2025-11-25"],
  ] as const) {
    it(`speaks ${name}`, async () => {
      const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
      await client.connect(new StreamableHTTPClientTransport(url));
      expect(client.getServerVersion()?.name).to.equal("oww-werkstatt");
      const icons = client.getServerVersion()?.icons?.map((icon) => icon.src);
      expect(icons?.[0]).to.match(/^data:image\/png;base64,/);
      expect(icons?.[1]).to.equal(`${ORIGIN}/icon.png`);
      expect(client.getNegotiatedProtocolVersion()).to.equal(version);
      await client.close();
    });
  }

  // Clients subscribe to whatever is offered here, and an open subscription
  // holds the request until the function times out.
  it("offers no change notifications and ends a subscription at once", async () => {
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await client.connect(new StreamableHTTPClientTransport(url));
    expect(client.getServerCapabilities()?.tools).to.deep.equal({ listChanged: false });

    const subscription = await client.listen({ toolsListChanged: true });
    expect(subscription.honoredFilter).to.deep.equal({});
    expect(await subscription.closed).to.equal("graceful");
    await client.close();
  });
});
