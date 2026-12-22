// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `/oauth/*` and `/.well-known/*`: the OAuth 2.1 server for the one MCP
 * endpoint (ADR-0055). Public clients only, so PKCE is what ties a code to
 * the app that asked for it.
 */

import { Router, type Request, type RequestHandler, type Response } from "express";
import { Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { MCP_PAGE_PATHS, MCP_SCOPES, type McpScope } from "@oww/shared";
import { configOf } from "../app";
import { isAllowedRedirect, mcpClient, type McpClient } from "../clients";
import type { McpConfig } from "../config";
import { mcpCollections } from "../entities";
import { redirectBack } from "./redirect";
import { exchangeCode, OAuthError, refreshTokens, revokeToken } from "./tokens";

/** Long enough to sign in with Google on the way. */
export const REQUEST_TTL_MS = 10 * 60 * 1000;

type Params = Record<string, unknown>;

/** One value or none; sent twice, it is ambiguous (RFC 6749 §3.1). */
function param(params: Params, name: string): string | undefined {
  const value = params[name];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > 2048) {
    throw new OAuthError("invalid_request", `Parameter ${name} is not usable.`);
  }
  return value;
}

function required(params: Params, name: string): string {
  const value = param(params, name);
  if (value === undefined) {
    throw new OAuthError("invalid_request", `Parameter ${name} is missing.`);
  }
  return value;
}

/** Left out, it can only mean the one resource this server has. */
function checkResource(params: Params, config: McpConfig): void {
  const resource = param(params, "resource");
  if (resource !== undefined && resource !== config.resource) {
    throw new OAuthError("invalid_target", "This server issues no tokens for that resource.");
  }
}

/** The known ones among the requested scopes; the answer names the result. */
function scopesOf(value: string | undefined): McpScope[] {
  const requested = (value ?? "read").split(" ");
  const scopes = MCP_SCOPES.filter((scope) => requested.includes(scope));
  if (!scopes.includes("read")) {
    throw new OAuthError("invalid_scope", "The scope read is required.");
  }
  return scopes;
}

/** Null unless both are known: only then may the browser be sent anywhere. */
function trustedRedirect(query: Params): { client: McpClient; redirectUri: string } | null {
  const client = mcpClient(query.client_id);
  const redirectUri = query.redirect_uri;
  if (!client || typeof redirectUri !== "string") return null;
  return isAllowedRedirect(client, redirectUri) ? { client, redirectUri } : null;
}

async function authorize(req: Request, res: Response): Promise<void> {
  const config = configOf(res);
  const query = req.query as Params;
  const trusted = trustedRedirect(query);
  if (!trusted) {
    // The one answer of these endpoints that a person sees.
    res
      .status(400)
      .type("text/plain")
      .send("Diese Anmeldung ist ungültig. Bitte starte sie in Claude nochmals.");
    return;
  }
  const { client, redirectUri } = trusted;
  let state: string | null = null;
  try {
    state = param(query, "state") ?? null;
    if (required(query, "response_type") !== "code") {
      throw new OAuthError("unsupported_response_type", "Only the code flow is supported.");
    }
    const codeChallenge = required(query, "code_challenge");
    if (
      param(query, "code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
    ) {
      throw new OAuthError("invalid_request", "PKCE with S256 is required.");
    }
    checkResource(query, config);
    const scopes = scopesOf(param(query, "scope"));

    const now = Date.now();
    const ref = await mcpCollections().authRequests.add({
      clientId: client.clientId,
      redirectUri,
      state,
      codeChallenge,
      scopes,
      resource: config.resource,
      issuer: config.origin,
      created: Timestamp.fromMillis(now),
      answeredAt: null,
      expiresAt: Timestamp.fromMillis(now + REQUEST_TTL_MS),
    });
    res.redirect(302, `${config.adminOrigin}${MCP_PAGE_PATHS.connect(ref.id)}`);
  } catch (err) {
    if (!(err instanceof OAuthError)) throw err;
    const answer = { error: err.code, error_description: err.message };
    res.redirect(302, redirectBack(redirectUri, answer, state, config.origin));
  }
}

function clientIdOf(body: Params): string {
  const client = mcpClient(required(body, "client_id"));
  if (!client) throw new OAuthError("invalid_client", "Unknown client.");
  return client.clientId;
}

async function token(req: Request, res: Response): Promise<void> {
  const config = configOf(res);
  const body = (req.body ?? {}) as Params;
  const grantType = required(body, "grant_type");
  const clientId = clientIdOf(body);
  checkResource(body, config);
  const common = { clientId, resource: config.resource };
  if (grantType === "authorization_code") {
    res.json(
      await exchangeCode({
        ...common,
        code: required(body, "code"),
        redirectUri: param(body, "redirect_uri"),
        codeVerifier: required(body, "code_verifier"),
      })
    );
  } else if (grantType === "refresh_token") {
    res.json(
      await refreshTokens({ ...common, refreshToken: required(body, "refresh_token") })
    );
  } else {
    throw new OAuthError("unsupported_grant_type", "This grant type is not supported.");
  }
}

async function revoke(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Params;
  const clientId = clientIdOf(body);
  await revokeToken(required(body, "token"), clientId);
  res.status(200).end();
}

/** Answers protocol errors as RFC 6749 §5.2; anything else is a fault. */
function endpoint(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    handler(req, res).catch((err: unknown) => {
      if (!(err instanceof OAuthError)) {
        next(err);
        return;
      }
      logger.warn("MCP OAuth request refused", { path: req.path, error: err.code });
      res
        .status(err.code === "invalid_client" ? 401 : 400)
        .json({ error: err.code, error_description: err.message });
    });
  };
}

const protectedResource: RequestHandler = (_req, res) => {
  const config = configOf(res);
  res.json({
    resource: config.resource,
    authorization_servers: [config.origin],
    // Without offline_access: that is between Claude and the sign-in.
    scopes_supported: ["read"],
    bearer_methods_supported: ["header"],
  });
};

const authorizationServer: RequestHandler = (_req, res) => {
  const { origin } = configOf(res);
  res.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    // Claude uses its published identity only if it finds both of these.
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    revocation_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [...MCP_SCOPES],
  });
};

export const oauthRouter: Router = Router();
oauthRouter.get("/.well-known/oauth-protected-resource", protectedResource);
oauthRouter.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
oauthRouter.get("/.well-known/oauth-authorization-server", authorizationServer);
oauthRouter.get("/oauth/authorize", endpoint(authorize));
oauthRouter.post("/oauth/token", endpoint(token));
oauthRouter.post("/oauth/revoke", endpoint(revoke));
