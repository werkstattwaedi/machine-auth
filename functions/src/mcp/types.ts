// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Interfaces between the parts of the MCP server (ADR-0055). */

import type { CallableRequest } from "firebase-functions/v2/https";
import type { McpCallables, McpMethod, McpScope } from "@oww/shared";
import type { McpConfig } from "./config";

/** Who an access token stands for. Rights are resolved separately. */
export interface McpPrincipal {
  uid: string;
  clientId: string;
  grantId: string;
  scopes: readonly McpScope[];
}

/**
 * Resolves the `Authorization` header of an MCP call; null for anything but
 * a live access token issued for `config.resource`. Never throws for a bad
 * token.
 */
export type AuthenticateBearer = (
  header: string | undefined,
  config: McpConfig
) => Promise<McpPrincipal | null>;

/** What a tool gets to work with. */
export interface McpToolContext {
  principal: McpPrincipal;
  config: McpConfig;
}

/** Handlers for some of the methods in `McpCallables`, typed by it. */
export type McpHandlers<M extends McpMethod> = {
  [K in M]: (
    request: CallableRequest<McpCallables[K]["request"]>
  ) => Promise<McpCallables[K]["response"]>;
};

export type McpOauthMethod =
  | "mcpGetAuthRequest"
  | "mcpApproveAuthRequest"
  | "mcpDenyAuthRequest"
  | "mcpListConnections"
  | "mcpDisconnect";
export type McpQueryMethod = Exclude<McpMethod, McpOauthMethod>;
