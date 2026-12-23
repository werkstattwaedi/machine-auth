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

import express from "express";
import { rateLimit } from "express-rate-limit";
import * as logger from "firebase-functions/logger";
import { mcpConfig, type McpConfig } from "./config";
import { authenticateBearer } from "./oauth/authenticate";
import { oauthRouter } from "./oauth/routes";

/** The configuration of the running request, set before any route runs. */
export function configOf(res: express.Response): McpConfig {
  return res.locals.mcpConfig as McpConfig;
}

async function handleMcp(req: express.Request, res: express.Response): Promise<void> {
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
  // Loaded only now: the SDK would otherwise slow every function's start.
  const { serveMcp } = await import("./server.js");
  await serveMcp(req, res, { principal, config });
}

export function createMcpApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // One proxy in front, as for `adminApp`.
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
  // Per address and instance, so best effort. Generous, because everyone on
  // claude.ai arrives from the same few addresses of Anthropic.
  app.use(
    rateLimit({
      windowMs: 60_000,
      limit: () => Number(process.env.MCP_RATE_LIMIT ?? 120),
      standardHeaders: "draft-7",
      legacyHeaders: false,
      message: { error: "temporarily_unavailable", error_description: "Too many requests." },
    })
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: false, limit: "64kb" }));

  app.use(oauthRouter);
  app.all("/mcp", (req, res, next) => {
    handleMcp(req, res).catch(next);
  });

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
