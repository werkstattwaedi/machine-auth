// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Speaks MCP for one authenticated request (ADR-0055). Only `app.ts` loads
 * this file, and lazily; code reached from here may import the SDK directly.
 *
 * Stateless: each request gets its own server object. 2026-07-28 is what
 * Claude uses for links during a call; older versions are answered on the
 * same address, because some Claude connections still open with them.
 */

import type { Request, Response } from "express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import * as logger from "firebase-functions/logger";
import { BUILD_VERSION } from "../util/build_info";
import { ICON_DATA_URL } from "./icon";
import { INSTRUCTIONS, registerTools } from "./query/tools";
import type { McpToolContext } from "./types";

export async function serveMcp(
  req: Request,
  res: Response,
  context: McpToolContext
): Promise<void> {
  // Protocol errors come from what the client sent, and a message may quote
  // it, so only the name is logged.
  const onerror = (error: Error) => logger.warn("MCP protocol error", { error: error.name });
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        {
          name: "oww-werkstatt",
          version: BUILD_VERSION,
          // Else an app may show the icon of our address's parent domain. The
          // inline one is for Claude and has to be first.
          icons: [
            { src: ICON_DATA_URL, mimeType: "image/png", sizes: ["128x128"] },
            { src: `${context.config.origin}/icon.png`, mimeType: "image/png", sizes: ["128x128"] },
          ],
        },
        {
          instructions: INSTRUCTIONS,
          // The SDK offers this by default, and clients then hold a request
          // open for changes that never come, until the function times out.
          capabilities: { tools: { listChanged: false } },
        }
      );
      registerTools(server, context);
      return server;
    },
    { responseMode: "json", onerror, logger: {} }
  );
  await toNodeHandler(handler, { onerror })(req, res, req.body);
}
