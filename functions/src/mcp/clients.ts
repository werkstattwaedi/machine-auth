// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The only OAuth clients we accept (ADR-0055): the published identities of
 * claude.ai, Claude Code, and Google Antigravity. Copied here instead of
 * fetched on each sign-in, so nobody who controls a client document can add a
 * redirect address. If a vendor changes them, sign-in stops until this file
 * follows.
 *
 * Checked against the published documents on 2026-12-22 (Claude) and
 * 2026-12-24 (Google Antigravity).
 */

export interface McpClient {
  clientId: string;
  /** Shown on the approval page and in the list of connected apps. */
  name: string;
  redirectUris: readonly string[];
  /** Native app: its redirect goes to a port that differs every time. */
  loopback: boolean;
}

export const MCP_CLIENTS: readonly McpClient[] = [
  {
    clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    name: "Claude",
    redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
    loopback: false,
  },
  {
    clientId: "https://claude.ai/oauth/claude-code-client-metadata",
    name: "Claude Code",
    redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
    loopback: true,
  },
  {
    clientId: "https://antigravity.google/oauth/client-metadata.json",
    name: "Google Antigravity",
    redirectUris: ["https://antigravity.google/oauth-callback"],
    loopback: false,
  },
];

export function mcpClient(clientId: unknown): McpClient | undefined {
  return MCP_CLIENTS.find((client) => client.clientId === clientId);
}

/**
 * Exact match, except that a loopback client may use any port (RFC 8252
 * §7.3). Works on the string and not on a parsed URL: a parser forgives
 * spellings that would then reach the browser unchanged.
 */
export function isAllowedRedirect(client: McpClient, redirectUri: string): boolean {
  if (client.redirectUris.includes(redirectUri)) return true;
  if (!client.loopback) return false;
  const match = /^(http:\/\/(?:localhost|127\.0\.0\.1)):(\d{1,5})(\/callback)$/.exec(redirectUri);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return false;
  return client.redirectUris.includes(`${match[1]}${match[3]}`);
}
