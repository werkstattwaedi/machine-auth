// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Where the MCP server lives (ADR-0055). Every address it hands out comes
 * from these params, never from the Host header: a token must not be bound
 * to an address the caller chose.
 */

import * as logger from "firebase-functions/logger";
import { defineString } from "firebase-functions/params";

// Empty (the default) switches the whole server off, so an installation
// that never set it up deploys and runs as before.
const mcpOriginParam = defineString("MCP_ORIGIN", { default: "" });

// Comma-separated mail domains whose accounts may use the server. Empty (the
// default) leaves it to the roles alone.
const accountDomainsParam = defineString("MCP_ACCOUNT_DOMAINS", { default: "" });

/**
 * Whether an account's address is in one of the allowed domains, exactly: a
 * subdomain is another domain. A list without a usable entry admits nobody.
 */
export function isAccountDomainAllowed(email: unknown, domains: string): boolean {
  if (domains.trim() === "") return true;
  if (typeof email !== "string") return false;
  const domain = email.slice(email.lastIndexOf("@") + 1).trim().toLowerCase();
  return (
    domain !== "" && domains.split(",").some((entry) => entry.trim().toLowerCase() === domain)
  );
}

/** The operations config may limit the server to accounts of our own domain. */
export function mayUseMcp(email: unknown): boolean {
  const domains = accountDomainsParam.value();
  const isDomain = (entry: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(entry.trim());
  if (domains.trim() !== "" && !domains.split(",").every(isDomain)) {
    logger.error("web.mcpAccountDomains must be mail domains separated by commas (operations config).");
  }
  return isAccountDomainAllowed(email, domains);
}

export interface McpConfig {
  /** `https://mcp.…`: the web app, and the OAuth issuer. No trailing slash. */
  origin: string;
  /** The MCP endpoint, exactly as a person enters it in Claude. */
  resource: string;
}

function isLocal(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

/** A bare origin, https unless it is this computer; null if it is not one. */
function parseOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && isLocal(url.hostname));
  if (!secure || value.replace(/\/$/, "") !== url.origin) return null;
  return url.origin;
}

export function mcpConfigFrom(mcpOrigin: string): McpConfig | null {
  if (mcpOrigin.trim() === "") return null;
  const origin = parseOrigin(mcpOrigin.trim());
  if (!origin) {
    logger.error("MCP server is off: web.mcpOrigin must be an https origin (operations config).");
    return null;
  }
  return { origin, resource: `${origin}/mcp` };
}

/** Null while the MCP server is not configured. */
export function mcpConfig(): McpConfig | null {
  const origin = mcpOriginParam.value();
  // The port-block broker runs the e2e emulators, hosting included, on a
  // different port each time; no config file can name it.
  const brokerPort = process.env.EMULATOR_HOSTING_PORT;
  if (origin === "" && process.env.FUNCTIONS_EMULATOR === "true" && brokerPort) {
    return mcpConfigFrom(`http://localhost:${brokerPort}`);
  }
  return mcpConfigFrom(origin);
}
