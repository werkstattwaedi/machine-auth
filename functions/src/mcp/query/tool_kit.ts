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

/** What the log line of a call says besides the tool. Never a parameter or a value. */
interface CallNote {
  collections?: string[];
  rows?: number;
}
export type Note = (more: CallNote) => void;

/**
 * Wraps the tools of one account. Each call leaves one line in the log.
 *
 * The SDK would hand the message of any error to Claude, and a database
 * error can name a document. Only our own two kinds may pass.
 */
export function guardFor({ uid }: McpPrincipal) {
  return function guarded<A>(
    tool: string,
    run: (args: A, ctx: ServerContext, note: Note) => Promise<CallToolResult | InputRequiredResult>
  ) {
    return async (args: A, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> => {
      const started = Date.now();
      const line: CallNote & { tool: string; uid: string } = { tool, uid };
      const called = (outcome: "ok" | "input_mistake" | "refused") =>
        logger.info("MCP tool called", { ...line, outcome, ms: Date.now() - started });
      try {
        const result = await run(args, ctx, (more) => Object.assign(line, more));
        // Such as a change that can't be made as proposed.
        called("isError" in result && result.isError ? "refused" : "ok");
        return result;
      } catch (err) {
        if (err instanceof ToolInputError) {
          called("input_mistake");
          return failure(err.message);
        }
        if (err instanceof AccessRefusedError) {
          logger.warn("MCP tool refused", { ...line, reason: err.reason });
          return failure(err.message);
        }
        const { name, code } = err as { name?: unknown; code?: unknown };
        logger.error("MCP tool failed", { ...line, error: name, code });
        return failure("Something went wrong on the server. Trying once more is fine.");
      }
    };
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
