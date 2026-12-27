// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * HTTP side of the MCP server (ADR-0055): `/mcp`, the OAuth endpoints and
 * the discovery documents, all behind the Hosting target "mcp".
 *
 * Paths are plain strings on purpose: Express comes in through other packages,
 * and its major versions disagree about patterns.
 *
 * There is no Origin check: nothing here trusts a cookie or the network, a
 * browser page of someone else has no token to send.
 */

import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import express from "express";
import { rateLimit, type Options } from "express-rate-limit";
import * as logger from "firebase-functions/logger";
import { mcpConfig, type McpConfig } from "./config";
import { authenticateBearer } from "./oauth/authenticate";
import { oauthRouter } from "./oauth/routes";
import type { McpPrincipal } from "./types";

/** The configuration of the running request, set before any route runs. */
export function configOf(res: express.Response): McpConfig {
  return res.locals.mcpConfig as McpConfig;
}

/** As Express matches "/mcp", which ignores case and a slash at the end. */
const isMcp = (req: express.Request) => /^\/mcp\/?$/i.test(req.path);

const principalOf = (res: express.Response) => res.locals.mcpPrincipal as McpPrincipal;

async function signIn(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): Promise<void> {
  const config = configOf(res);
  const principal = await authenticateBearer(req.headers.authorization, config);
  if (!principal) {
    // Claude starts the sign-in only on this status and header.
    const metadata = `${config.origin}/.well-known/oauth-protected-resource/mcp`;
    const error = req.headers.authorization ? ', error="invalid_token"' : "";
    res
      .status(401)
      .set("WWW-Authenticate", `Bearer resource_metadata="${metadata}", scope="read"${error}`)
      .json({ error: "invalid_token" });
    return;
  }
  res.locals.mcpPrincipal = principal;
  next();
}

async function handleMcp(req: express.Request, res: express.Response): Promise<void> {
  // Loaded only now: the SDK would otherwise slow every function's start.
  const { serveMcp } = await import("./server.js");
  await serveMcp(req, res, { principal: principalOf(res), config: configOf(res) });
}

/**
 * Requests per minute; each instance counts for itself, so best effort.
 * A refusal is a 429 with Retry-After.
 */
function limited(options: Partial<Options> = {}, factor = 1): express.RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit: () => factor * Number(process.env.MCP_RATE_LIMIT ?? 120),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "temporarily_unavailable", error_description: "Too many requests." },
    ...options,
  });
}

/** One subscriber has a whole /64 of IPv6 addresses, so that counts as one. */
export function networkOf(address: string): string {
  if (!isIPv6(address) || address.includes(".")) return address;
  const [head, tail] = address.split("::").map((part) => part.split(":").filter(Boolean));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":");
}

/** The wide limit of the last address, which may be shared by many callers. */
function limitedPerProxy(factor: number): express.RequestHandler {
  return limited(
    {
      keyGenerator: (req) => networkOf(req.ip ?? ""),
      // The headers tell a caller about their own limit, not this one.
      standardHeaders: false,
      handler: (_req, res, _next, options) => {
        res.set("Retry-After", "60").status(options.statusCode).json(options.message);
      },
    },
    factor
  );
}

/**
 * The caller, as the whole X-Forwarded-For chain. Behind Hosting the last
 * address is one of Google's proxies, shared by everybody; which entry before
 * it is the caller is not documented. With the whole chain nobody can end up
 * with somebody else's key: the proxies append the sender's own address. A
 * forged beginning only gives a caller more keys of their own, and `perProxy`
 * bounds that.
 */
function callerKey(req: express.Request): string {
  const chain = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "");
  return createHash("sha256").update(chain.replace(/\s+/g, "")).digest("base64url");
}

export function createMcpApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // Only the last address is sure: the caller's when the function is called
  // directly, a proxy's behind Hosting.
  app.set("trust proxy", 1);

  app.use((_req, res, next) => {
    // Hosting's CDN must never keep a token, a redirect or a result.
    res.set("Cache-Control", "no-store");
    const config = mcpConfig();
    if (!config) {
      res.status(503).json({
        error: "temporarily_unavailable",
        error_description: "The MCP server is not configured in this environment.",
      });
      return;
    }
    res.locals.mcpConfig = config;
    next();
  });
  // Everyone on claude.ai arrives from the same few addresses of Anthropic, so
  // for /mcp the address only stops a flood; the account has the real limit.
  const perCaller = limited({ keyGenerator: callerKey });
  const mcpPerCaller = limited({ keyGenerator: callerKey }, 10);
  const perProxy = limitedPerProxy(10);
  const mcpPerProxy = limitedPerProxy(100);
  // The caller's own limit first: what it refuses must not use up the shared one.
  app.use((req, res, next) => (isMcp(req) ? mcpPerCaller : perCaller)(req, res, next));
  app.use((req, res, next) => (isMcp(req) ? mcpPerProxy : perProxy)(req, res, next));
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false, limit: "64kb" }));

  app.use(oauthRouter);
  app.all(
    "/mcp",
    (req, res, next) => {
      signIn(req, res, next).catch(next);
    },
    limited({
      keyGenerator: (_req, res) => principalOf(res).uid,
      handler: (_req, res, _next, options) => {
        logger.warn("MCP account over its limit", { uid: principalOf(res).uid });
        res.status(options.statusCode).json(options.message);
      },
    }),
    (req, res, next) => {
      handleMcp(req, res).catch(next);
    }
  );

  app.use((_req: express.Request, res: express.Response) => {
    res.status(404).json({ error: "not_found" });
  });
  app.use(
    (
      err: Error & { status?: number; code?: unknown },
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      // The name only: a message can quote the request or a document.
      const detail = { path: req.path, error: err.name, code: err.code };
      const clientFault = err.status !== undefined && err.status >= 400 && err.status < 500;
      if (clientFault) logger.warn("MCP request refused", detail);
      else logger.error("MCP request failed", detail);
      if (res.headersSent) {
        next(err);
        return;
      }
      res
        .status(clientFault ? err.status! : 500)
        .json({ error: clientFault ? "invalid_request" : "server_error" });
    }
  );
  return app;
}
