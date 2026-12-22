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
const adminDomainParam = defineString("ADMIN_DOMAIN", { default: "" });

export interface McpConfig {
  /** `https://mcp.…`, also the OAuth issuer. No trailing slash. */
  origin: string;
  /** The MCP endpoint, exactly as a person enters it in Claude. */
  resource: string;
  /** The admin app, which holds the approval page and the result pages. */
  adminOrigin: string;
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
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && isLocal(url.hostname));
  if (!secure || value.replace(/\/$/, "") !== url.origin) return null;
  return url.origin;
}

export function mcpConfigFrom(mcpOrigin: string, adminDomain: string): McpConfig | null {
  if (mcpOrigin.trim() === "") return null;
  const origin = parseOrigin(mcpOrigin.trim());
  const adminOrigin = parseOrigin(`https://${adminDomain.trim()}`);
  if (!origin || !adminOrigin) {
    logger.error(
      "MCP server is off: web.mcpOrigin must be an https origin and " +
        "web.adminDomain a host name (operations config)."
    );
    return null;
  }
  return { origin, resource: `${origin}/mcp`, adminOrigin };
}

/** Null while the MCP server is not configured. */
export function mcpConfig(): McpConfig | null {
  const origin = mcpOriginParam.value();
  // The port-block broker runs the e2e emulators, hosting included, on a
  // different port each time; no config file can name it.
  const brokerPort = process.env.EMULATOR_HOSTING_PORT;
  if (origin === "" && process.env.FUNCTIONS_EMULATOR === "true" && brokerPort) {
    return mcpConfigFrom(`http://localhost:${brokerPort}`, "localhost:5189");
  }
  return mcpConfigFrom(origin, adminDomainParam.value());
}
