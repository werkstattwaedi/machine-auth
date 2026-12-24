// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The MCP tools for changes (ADR-0057). They only store proposals; there is
 * no tool that applies one.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import type { DocumentReference } from "firebase-admin/firestore";
import { z } from "zod";
import { MCP_PAGE_PATHS } from "@oww/shared";
import { formatWorkshopDateTime } from "../../util/workshop_timezone";
import { requireCapability, requireToolAccount } from "../capabilities";
import { ToolInputError } from "../query/errors";
import { findSealed, type HandleCodec } from "../query/handles";
import { isPlainMap } from "../query/read";
import { visible } from "../query/render";
import { openSession, startSession, type QuerySession } from "../query/sessions";
import {
  NO_HANDLES,
  READ_ONLY,
  SAVES,
  failure,
  guardFor,
  json,
  session,
  sessionOf,
} from "../query/tool_kit";
import type { McpToolContext } from "../types";
import {
  MAX_OPERATIONS,
  canUndo,
  newIdsFor,
  openChange,
  previewChange,
  saveChange,
} from "./changes";
import { AREA_NAMES, type StoredRef } from "./operation";
import { AREAS, OPERATIONS, isOperation } from "./operations";
import type { Phrase } from "./phrase";
import type { PlannedOperation } from "./run";
import { fieldsOf, shapeOf } from "./schema";

/** A whole workshop of articles would only fill the chat. */
const MAX_LISTED = 20;

const LABEL = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

/** For the log. A change's own records only, by collection. */
const collectionsOf = (
  items: readonly { writes: readonly { ref: DocumentReference }[] }[]
): string[] => [...new Set(items.flatMap(({ writes }) => writes.map(({ ref }) => ref.parent.id)))];

/** Handles become references; anywhere else neither they nor hidden values fit. */
function withReferences(value: unknown, codec: Pick<HandleCodec, "open">): unknown {
  if (typeof value === "string") {
    if (
      findSealed(value).some(({ sealed }) => sealed.startsWith("hidden_") || codec.open(sealed))
    ) {
      throw new ToolInputError("Handles and hidden values can't be part of a text.");
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => withReferences(v, codec));
  if (!isPlainMap(value)) return value;
  if (typeof value.handle === "string") {
    const opened = codec.open(value.handle);
    if (opened?.type === "record") return { $ref: opened.path } satisfies StoredRef;
    throw new ToolInputError(
      "This is no handle of this session. Pass the session it came from, and the handle unchanged."
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, part]) => [key, withReferences(part, codec)])
  );
}

/** Every mistake at once, so that one more try is enough. Quotes no value. */
function checkOperations(
  given: readonly Record<string, unknown>[],
  codec: Pick<HandleCodec, "open">
): PlannedOperation[] {
  const mistakes: string[] = [];
  const labels = new Set<string>();
  const operations = given.map(({ op, as, ...input }, i): PlannedOperation | null => {
    const at = `operations[${i}]`;
    if (typeof op !== "string" || !isOperation(op)) {
      mistakes.push(`${at}: there is no such operation. See describe_changes.`);
      return null;
    }
    if (as !== undefined) {
      if (typeof as !== "string" || !LABEL.test(as) || labels.has(as)) {
        mistakes.push(`${at}.as: must be a word that no other operation uses.`);
        return null;
      }
      labels.add(as);
    }
    const parsed = OPERATIONS[op].input.safeParse(input);
    if (!parsed.success) {
      for (const { path, code, message } of parsed.error.issues) {
        const text = code === "unrecognized_keys" ? "has a field that doesn't exist" : message;
        mistakes.push(`${[at, ...path].join(".")}: ${text}`);
      }
      return null;
    }
    const checked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed.data)) {
      try {
        checked[key] = withReferences(value, codec);
      } catch (err) {
        if (!(err instanceof ToolInputError)) throw err;
        mistakes.push(`${at}.${key}: ${err.message}`);
      }
    }
    return {
      op,
      shape: shapeOf(OPERATIONS[op]),
      ...(typeof as === "string" ? { as } : {}),
      input: checked,
    };
  });
  if (mistakes.length > 0) throw new ToolInputError(mistakes.slice(0, 20).join("\n"));
  return operations as PlannedOperation[];
}

/** With handles in place of names. */
const textFor = (codec: Pick<HandleCodec, "record">) => (phrase: Phrase) =>
  phrase
    .map((part) => (typeof part === "string" ? part : (codec.record(part.path) ?? "(Eintrag)")))
    .join("");

export function registerChangeTools(
  server: McpServer,
  { principal, config }: McpToolContext
): void {
  const guarded = guardFor(principal);
  server.registerTool(
    "describe_changes",
    {
      title: "Describe the possible changes",
      description:
        "Lists the operations that propose_changes takes, by area; with `area` also their fields " +
        "and the current settings of that area. Call it before proposing something.",
      inputSchema: z.object({ area: z.enum(AREA_NAMES).optional() }),
      annotations: READ_ONLY,
    },
    guarded("describe_changes", async ({ area }: { area?: (typeof AREA_NAMES)[number] }) => {
      const access = await requireToolAccount(principal);
      const allowed = Object.values(OPERATIONS).filter(
        (op) => access.capabilities.includes(op.capability) && (!area || op.area === area)
      );
      const areas = [...new Set(allowed.map((op) => op.area))];
      return json(
        Object.fromEntries(
          await Promise.all(
            areas.map(async (name) => [
              name,
              {
                description: AREAS[name].description,
                ...(area && AREAS[name].current ? { current: await AREAS[name].current() } : {}),
                operations: allowed
                  .filter((op) => op.area === name)
                  .map((op) => {
                    if (!area) return op.name;
                    return { op: op.name, description: op.description, fields: fieldsOf(op) };
                  }),
              },
            ])
          )
        )
      );
    })
  );

  server.registerTool(
    "propose_changes",
    {
      title: "Änderung vorbereiten",
      description:
        "Prepares changes and returns a link to our page, where the person sees them with names, " +
        "before and after, unticks what they don't want, and applies the rest. Nothing is changed " +
        "before that. You get back what each operation leads to, or why it is refused; then " +
        "nothing is saved: correct it and propose again. Put what belongs together into one " +
        "call. Operations run in order, and each sees the ones before it.",
      inputSchema: z.object({
        session,
        title: z
          .string()
          .min(1)
          .max(150)
          .describe("What it is about, in the person's language and without names or handles."),
        operations: z
          .array(
            z
              .looseObject({
                op: z.string().max(60).describe("Name from describe_changes."),
                as: z
                  .string()
                  .max(40)
                  .optional()
                  .describe(
                    'A label for the record it creates; later operations name it as {"new": label}.'
                  ),
              })
              .describe("With the fields of that operation next to op.")
          )
          .min(1)
          .max(MAX_OPERATIONS),
      }),
      annotations: SAVES,
    },
    guarded(
      "propose_changes",
      async (
        args: { session?: string; title: string; operations: Record<string, unknown>[] },
        _ctx,
        note
      ) => {
        await requireToolAccount(principal);
        const existing = await sessionOf(principal, args.session);
        const codec = existing?.codec ?? NO_HANDLES;
        const operations = checkOperations(args.operations, codec);
        if (findSealed(args.title).length > 0) {
          throw new ToolInputError("The title can't hold handles or hidden values.");
        }
        for (const capability of new Set(operations.map(({ op }) => OPERATIONS[op].capability))) {
          await requireCapability(principal, capability, []);
        }

        const newIds = newIdsFor(operations);
        const batch = await previewChange(operations, newIds, principal.uid);
        note({ collections: collectionsOf(batch.items) });
        const refused = batch.items.filter((item) => item.problem);
        if (!batch.applicable) {
          const text = textFor(codec);
          return failure(
            JSON.stringify({
              status: "refused",
              problems: [
                ...refused.map((item) => ({ operation: item.index, problem: text(item.problem!) })),
                ...batch.problems.map((problem) => ({ problem: text(problem) })),
              ],
              next:
                refused.length + batch.problems.length > 0
                  ? "Nothing was saved. Correct it and propose all of it again."
                  : "Nothing was saved: everything is already as proposed.",
            })
          );
        }

        const s = existing ?? (await startSession(principal));
        const text = textFor(s.codec);
        const id = await saveChange(visible(args.title), operations, newIds, batch, s);
        return json({
          status: "proposed",
          session: s.id,
          change: id,
          link: `${config.origin}${MCP_PAGE_PATHS.change(id)}`,
          operations: batch.items.map((item) => ({
            operation: item.index,
            records: item.writes
              .slice(0, MAX_LISTED)
              .map(({ ref }) => s.codec.record(ref.path) ?? "(settings)"),
            ...(item.writes.length > MAX_LISTED ? { recordsInAll: item.writes.length } : {}),
            effects: item.effects.map(text),
          })),
          ...(canUndo(operations) ? {} : { undo: "Impossible once it is applied. Tell them." }),
          expires: formatWorkshopDateTime(s.expiresAt.toDate(), "yyyy-MM-dd"),
          next:
            "Nothing is changed yet. Say briefly what the change does and what it leads to, and " +
            "give them the link. Once they say they are done, call get_change.",
        });
      }
    )
  );

  server.registerTool(
    "get_change",
    {
      title: "Get what became of a change",
      description:
        "Says whether a change from propose_changes was applied, which of its operations, and " +
        "whether it was undone. Call it once the person says they are done, not in a loop.",
      inputSchema: z.object({
        change: z.string().max(64).describe("Change id from propose_changes."),
      }),
      annotations: READ_ONLY,
    },
    guarded("get_change", async (args: { change: string }, _ctx, note) => {
      await requireToolAccount(principal);
      const change = await openChange(args.change);
      if (change?.data.userId.id !== principal.uid) {
        throw new ToolInputError("This change does not exist or has expired. Propose it again.");
      }
      const { status, applied, sessionRef } = change.data;
      if (status === "proposed") {
        return json({
          status,
          link: `${config.origin}${MCP_PAGE_PATHS.change(args.change)}`,
          next: "Nobody has applied it yet. Wait until they say they are done.",
        });
      }
      note({ collections: collectionsOf(applied ?? []) });
      // The change outlives its session, and with it the handles.
      const s = await openSession(sessionRef as DocumentReference as QuerySession["ref"]);
      return json({
        status,
        operations: (applied ?? []).map(({ index, writes, failure }) => ({
          operation: index,
          ...(failure && s ? { failed: textFor(s.codec)(failure.parts) } : {}),
          records: writes
            .slice(0, MAX_LISTED)
            .map(({ ref }) => s?.codec.record(ref.path) ?? "(ended session)"),
          ...(writes.length > MAX_LISTED ? { recordsInAll: writes.length } : {}),
        })),
      });
    })
  );
}
