// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { DocumentReference } from "firebase-admin/firestore";
import { isLive, mcpCollections, type McpGrantEntity } from "../entities";
import type { McpConfig } from "../config";
import type { McpPrincipal } from "../types";
import { tokenHash } from "./tokens";

/**
 * Resolves the `Authorization` header of an MCP call; null for anything but
 * a live access token issued for `config.resource`. Never throws for a bad
 * token.
 */
export async function authenticateBearer(
  header: string | undefined,
  config: McpConfig
): Promise<McpPrincipal | null> {
  const match = /^Bearer +([A-Za-z0-9_-]{20,200})$/i.exec(header ?? "");
  if (!match) return null;
  const token = (await mcpCollections().tokens.doc(tokenHash(match[1])).get()).data();
  if (!token || token.kind !== "access" || !isLive(token)) return null;
  // The grant decides: a disconnected app keeps token documents for a moment.
  const grantRef = token.grantRef as DocumentReference<McpGrantEntity>;
  const grant = (await grantRef.get()).data();
  if (!grant || grant.revokedAt || !isLive(grant) || grant.resource !== config.resource) {
    return null;
  }
  return {
    uid: grant.userId.id,
    clientId: grant.clientId,
    grantId: grantRef.id,
    scopes: grant.scopes,
  };
}
