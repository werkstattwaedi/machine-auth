// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { MCP_E2E_BUILD, mcpHostingForTests, type HostingConfig } from "./port-block-hosting.ts";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const { hosting } = JSON.parse(readFileSync(resolve(root, "firebase.json"), "utf-8")) as {
  hosting: HostingConfig[];
};
const deployed = hosting.find((h) => h.target === "mcp")!;

function policy(site: HostingConfig): Map<string, string> {
  const value = site.headers
    ?.flatMap((h) => h.headers)
    .find((h) => h.key === "Content-Security-Policy")?.value;
  assert.ok(value, "the MCP site must have a content security policy");
  return new Map(
    value.split("; ").map((d) => [d.slice(0, d.indexOf(" ")), d.slice(d.indexOf(" ") + 1)])
  );
}

test("e2e runs meet the deployed rewrites, headers and policy", () => {
  const site = mcpHostingForTests(hosting);
  assert.equal(site.target, undefined);
  assert.equal(site.predeploy, undefined);
  assert.equal(site.public, MCP_E2E_BUILD);
  assert.deepEqual(site.rewrites, deployed.rewrites);
  assert.equal(site.headers?.length, deployed.headers?.length);

  const before = policy(deployed);
  const after = policy(site);
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [name, value] of after) {
    const emulators = name === "connect-src" || name === "frame-src";
    assert.equal(
      value,
      before.get(name) + (emulators ? " http://127.0.0.1:* http://localhost:*" : "")
    );
  }
});

test("the deployed policy names no machine of ours and allows no foreign script", () => {
  const p = policy(deployed);
  assert.equal(p.get("default-src"), "'none'");
  assert.equal(p.get("frame-ancestors"), "'none'");
  assert.equal(p.get("script-src"), "'self' https://apis.google.com");
  assert.doesNotMatch(JSON.stringify(deployed), /localhost|127\.0\.0\.1/);
});

test("the server's paths go to the function, everything else to the app", () => {
  const [server, app] = deployed.rewrites as [
    { regex: string; function: { functionId: string } },
    { source: string; destination: string },
  ];
  assert.equal(server.function.functionId, "mcp");
  const toServer = (path: string) => new RegExp(server.regex).test(path);
  for (const path of [
    "/mcp",
    // As somebody may well type it into Claude.
    "/mcp/",
    "/oauth/authorize",
    "/oauth/token",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
  ]) {
    assert.ok(toServer(path), path);
  }
  for (const path of ["/", "/connect/abc", "/connections", "/queries/mcp", "/mcp/x", "/mcpx"]) {
    assert.ok(!toServer(path), path);
  }
  assert.deepEqual(app, { source: "**", destination: "/index.html" });
});
