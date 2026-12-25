// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { isAllowedRedirect, mcpClient } from "./clients";

const CLAUDE = mcpClient("https://claude.ai/oauth/mcp-oauth-client-metadata")!;
const CLAUDE_CODE = mcpClient("https://claude.ai/oauth/claude-code-client-metadata")!;
const ANTIGRAVITY = mcpClient("https://antigravity.google/oauth/client-metadata.json")!;

describe("MCP clients", () => {
  it("knows only the pinned identities", () => {
    expect(mcpClient("https://example.com/client.json")).to.equal(undefined);
    expect(mcpClient(undefined)).to.equal(undefined);
  });

  it("takes claude.ai's one address exactly", () => {
    expect(isAllowedRedirect(CLAUDE, "https://claude.ai/api/mcp/auth_callback")).to.equal(true);
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback/",
      "https://claude.ai/api/mcp/auth_callback?next=x",
      "https://claude.ai:8443/api/mcp/auth_callback",
      "http://claude.ai/api/mcp/auth_callback",
      "http://localhost:3118/callback",
    ]) {
      expect(isAllowedRedirect(CLAUDE, uri), uri).to.equal(false);
    }
  });

  it("takes Google Antigravity's one address exactly", () => {
    expect(isAllowedRedirect(ANTIGRAVITY, "https://antigravity.google/oauth-callback")).to.equal(
      true
    );
    for (const uri of [
      "https://antigravity.google/oauth-callback/",
      "https://antigravity.google/oauth-callback?next=x",
      "https://antigravity.google:8443/oauth-callback",
      "http://antigravity.google/oauth-callback",
      "https://antigravity.google.com/oauth/callback",
      "http://localhost:3118/callback",
    ]) {
      expect(isAllowedRedirect(ANTIGRAVITY, uri), uri).to.equal(false);
    }
  });

  it("takes Claude Code's loopback address on any port", () => {
    for (const uri of [
      "http://localhost/callback",
      "http://localhost:3118/callback",
      "http://127.0.0.1:65535/callback",
    ]) {
      expect(isAllowedRedirect(CLAUDE_CODE, uri), uri).to.equal(true);
    }
    for (const uri of [
      "http://localhost:0/callback",
      "http://localhost:65536/callback",
      "http://localhost:3118/callback/",
      "http://localhost:3118/callback#x",
      "http://localhost:3118/callback\n",
      "http://localhost:3118/other",
      "https://localhost:3118/callback",
      "http://localhost:80@evil.example/callback",
      "http://localhost.evil.example:3118/callback",
      "http://127.0.0.2:3118/callback",
      "https://claude.ai/api/mcp/auth_callback",
    ]) {
      expect(isAllowedRedirect(CLAUDE_CODE, uri), JSON.stringify(uri)).to.equal(false);
    }
  });
});
