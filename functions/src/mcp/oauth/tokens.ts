// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Codes and tokens of the MCP server's own OAuth server (ADR-0055).
 *
 * All of them are random and stored only as their hash. Whatever is single
 * use is checked and marked in the same transaction that reads the grant, so
 * neither a parallel request nor a disconnect can slip in between.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import {
  getFirestore,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Transaction,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { AccessRefusedError, resolveAccount } from "../capabilities";
import { revokeGrant } from "../cleanup";
import { isLive, mcpCollections, type McpGrantEntity } from "../entities";

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

export const CODE_TTL_MS = 60 * SECOND;
export const ACCESS_TTL_MS = 60 * 60 * SECOND;
export const GRANT_TTL_MS = 30 * DAY;
/**
 * How long a used refresh token still gets its answer again. Claude waits up
 * to 30 s for a refresh before it gives up and retries.
 */
export const REFRESH_RETRY_MS = 60 * SECOND;

/** An error of the OAuth protocol. The description must hold no request data. */
export class OAuthError extends Error {
  constructor(
    readonly code:
      | "invalid_request"
      | "invalid_client"
      | "invalid_grant"
      | "invalid_scope"
      | "invalid_target"
      | "unsupported_grant_type"
      | "unsupported_response_type",
    description: string
  ) {
    super(description);
    this.name = "OAuthError";
  }
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token?: string;
  scope: string;
}

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Document id of a code or token. */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The refresh token that replaces `token`. Derived, so a retry gets the very
 * same one: with a second random one, both would stay valid and a stolen
 * token could branch off unnoticed. It takes the raw token (which we don't
 * store) and the salt (which never leaves the server), so neither a thief nor
 * our database can work it out alone.
 */
export function successorOf(token: string, salt: string): string {
  return createHmac("sha256", token).update(salt).digest("base64url");
}

/** PKCE S256 (RFC 7636 §4.6). */
export function verifiesChallenge(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const expected = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const actual = Buffer.from(challenge);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const invalidGrant = () =>
  new OAuthError("invalid_grant", "The code or token is invalid, expired or was used before.");

type GrantSnapshot = DocumentSnapshot<McpGrantEntity>;

/** The grant behind a code or token, if it still allows anything. */
function usableGrant(snap: GrantSnapshot, clientId: string, resource: string): McpGrantEntity {
  const grant = snap.data();
  if (
    !grant ||
    grant.revokedAt ||
    !isLive(grant) ||
    grant.clientId !== clientId ||
    grant.resource !== resource
  ) {
    throw invalidGrant();
  }
  return grant;
}

/** No new token for an account that lost its rights or its sign-in. */
async function requireAccount(grant: McpGrantEntity): Promise<void> {
  try {
    await resolveAccount(grant.userId.id);
  } catch (err) {
    throw err instanceof AccessRefusedError ? invalidGrant() : err;
  }
}

function issue(
  tx: Transaction,
  grantRef: DocumentReference,
  grant: McpGrantEntity,
  grantEndMs: number,
  refreshToken: string | undefined
): TokenResponse {
  const { tokens } = mcpCollections();
  const accessToken = randomToken();
  const now = Date.now();
  const accessEndMs = Math.min(now + ACCESS_TTL_MS, grantEndMs);
  const common = { userId: grant.userId, grantRef, usedAt: null };
  tx.create(tokens.doc(tokenHash(accessToken)), {
    ...common,
    kind: "access",
    expiresAt: Timestamp.fromMillis(accessEndMs),
  });
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: Math.floor((accessEndMs - now) / SECOND),
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    scope: grant.scopes.join(" "),
  };
}

function storeRefreshToken(
  tx: Transaction,
  token: string,
  grantRef: DocumentReference,
  grant: McpGrantEntity,
  grantEndMs: number
): void {
  tx.create(mcpCollections().tokens.doc(tokenHash(token)), {
    kind: "refresh",
    userId: grant.userId,
    grantRef,
    usedAt: null,
    expiresAt: Timestamp.fromMillis(grantEndMs),
  });
}

/** "reused" instead of an exception: throwing would roll back the mark. */
type Outcome = TokenResponse | { reusedGrant: DocumentReference<McpGrantEntity> };

/** Ends the grant within the transaction that noticed the reuse. */
function markReused(tx: Transaction, grant: GrantSnapshot): Outcome {
  if (grant.exists && !grant.data()?.revokedAt) {
    tx.update(grant.ref, { revokedAt: Timestamp.now() });
  }
  return { reusedGrant: grant.ref as DocumentReference<McpGrantEntity> };
}

async function settle(outcome: Outcome): Promise<TokenResponse> {
  if (!("reusedGrant" in outcome)) return outcome;
  // Whoever holds the copy, one of the two is not the app that was approved.
  logger.warn("MCP code or refresh token used twice, connection ended", {
    grantId: outcome.reusedGrant.id,
  });
  await revokeGrant(getFirestore(), outcome.reusedGrant);
  throw invalidGrant();
}

export async function exchangeCode(params: {
  code: string;
  clientId: string;
  /** OAuth 2.1 clients leave it out here; PKCE covers what it was for. */
  redirectUri: string | undefined;
  codeVerifier: string;
  resource: string;
}): Promise<TokenResponse> {
  const { authCodes } = mcpCollections();
  const codeRef = authCodes.doc(tokenHash(params.code));
  const outcome = await getFirestore().runTransaction(async (tx): Promise<Outcome> => {
    const code = (await tx.get(codeRef)).data();
    if (!code) throw invalidGrant();
    const grantRef = code.grantRef as DocumentReference<McpGrantEntity>;
    const grantSnap = await tx.get(grantRef);
    if (code.usedAt) return markReused(tx, grantSnap);
    const grant = usableGrant(grantSnap, params.clientId, params.resource);
    if (
      !isLive(code) ||
      code.clientId !== params.clientId ||
      (params.redirectUri !== undefined && code.redirectUri !== params.redirectUri) ||
      !verifiesChallenge(params.codeVerifier, code.codeChallenge)
    ) {
      throw invalidGrant();
    }
    await requireAccount(grant);

    const now = Timestamp.now();
    const grantEndMs = grant.created.toMillis() + GRANT_TTL_MS;
    tx.update(codeRef, { usedAt: now });
    tx.update(grantRef, { lastUsedAt: now, expiresAt: Timestamp.fromMillis(grantEndMs) });
    let refreshToken: string | undefined;
    if (grant.scopes.includes("offline_access")) {
      refreshToken = randomToken();
      storeRefreshToken(tx, refreshToken, grantRef, grant, grantEndMs);
    }
    return issue(tx, grantRef, grant, grantEndMs, refreshToken);
  });
  return settle(outcome);
}

export async function refreshTokens(params: {
  refreshToken: string;
  clientId: string;
  resource: string;
}): Promise<TokenResponse> {
  const { tokens } = mcpCollections();
  const tokenRef = tokens.doc(tokenHash(params.refreshToken));
  const outcome = await getFirestore().runTransaction(async (tx): Promise<Outcome> => {
    const token = (await tx.get(tokenRef)).data();
    if (!token || token.kind !== "refresh") throw invalidGrant();
    const grantRef = token.grantRef as DocumentReference<McpGrantEntity>;
    const grantSnap = await tx.get(grantRef);

    const salt = token.successorSalt ?? randomToken();
    const successor = successorOf(params.refreshToken, salt);
    if (token.usedAt) {
      const next = (await tx.get(tokens.doc(tokenHash(successor)))).data();
      // Once the next token was used, the answer had arrived after all.
      const isRetry =
        Date.now() - token.usedAt.toMillis() <= REFRESH_RETRY_MS && !!next && !next.usedAt;
      if (!isRetry) return markReused(tx, grantSnap);
    }
    if (!isLive(token)) throw invalidGrant();
    const grant = usableGrant(grantSnap, params.clientId, params.resource);
    await requireAccount(grant);

    const grantEndMs = grant.expiresAt.toMillis();
    if (!token.usedAt) {
      const now = Timestamp.now();
      tx.update(tokenRef, { usedAt: now, successorSalt: salt });
      storeRefreshToken(tx, successor, grantRef, grant, grantEndMs);
      // Hourly at most, which is precise enough and saves a write per call.
      tx.update(grantRef, { lastUsedAt: now });
    }
    return issue(tx, grantRef, grant, grantEndMs, successor);
  });
  return settle(outcome);
}

/**
 * RFC 7009. A refresh token stands for the connection and ends it; an access
 * token ends alone. An unknown token counts as revoked.
 */
export async function revokeToken(token: string, clientId: string): Promise<void> {
  const ref = mcpCollections().tokens.doc(tokenHash(token));
  const stored = (await ref.get()).data();
  if (!stored) return;
  const grantRef = stored.grantRef as DocumentReference<McpGrantEntity>;
  const grant = (await grantRef.get()).data();
  if (grant && grant.clientId !== clientId) throw invalidGrant();
  if (stored.kind === "refresh") await revokeGrant(getFirestore(), grantRef);
  else await ref.delete();
}
