// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** What every MCP tool needs: answers, errors, and the session of a call. */

import type {
  CallToolResult,
  InputRequiredResult,
  ServerContext,
} from "@modelcontextprotocol/server";
import * as logger from "firebase-functions/logger";
import { z } from "zod";
import { AccessRefusedError } from "../capabilities";
import type { McpPrincipal } from "../types";
import { ToolInputError } from "./errors";
import { SESSION_DAYS, openOwnSession, type QuerySession } from "./sessions";

export const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;
/** Stores a query, page or proposal of its own; changes none of the workshop's data. */
export const SAVES = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;

export const session = z
  .string()
  .max(64)
  .optional()
  .describe("Session id from an earlier result in this chat. Leave out only for the first call.");
export const json = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
export const failure = (text: string): CallToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

/**
 * The SDK would hand the message of any error to Claude, and a database
 * error can name a document. Only our own two kinds may pass.
 */
export function guarded<A>(
  tool: string,
  run: (args: A, ctx: ServerContext) => Promise<CallToolResult | InputRequiredResult>
) {
  return async (args: A, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
    try {
      return await run(args, ctx);
    } catch (err) {
      if (err instanceof ToolInputError) return failure(err.message);
      if (err instanceof AccessRefusedError) {
        logger.warn("MCP tool refused", { tool, reason: err.reason });
        return failure(err.message);
      }
      const { name, code } = err as { name?: unknown; code?: unknown };
      logger.error("MCP tool failed", { tool, error: name, code });
      return failure("Something went wrong on the server. Trying once more is fine.");
    }
  };
}

const ENDED =
  `This session does not exist or has ended (they last up to ${SESSION_DAYS} days). ` +
  "Leave `session` out and repeat the query; the old handles no longer work.";

/** The session of a call, or null for a first one. */
export async function sessionOf(
  principal: McpPrincipal,
  id: string | undefined
): Promise<QuerySession | null> {
  if (id === undefined) return null;
  const found = await openOwnSession(principal.uid, id);
  if (!found) throw new ToolInputError(ENDED);
  return found;
}

/** For a call without a session: it can hold no handles that we issued. */
export const NO_HANDLES = { record: () => null, hidden: () => "", open: () => null };
