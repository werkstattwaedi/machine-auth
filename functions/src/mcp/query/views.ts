// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Views (ADR-0055): a page Claude wrote, with handles where names belong. */

import type { McpTextPart, McpViewBlock } from "@oww/shared";
import { mcpCollections } from "../entities";
import { ToolInputError } from "./errors";
import { resolveTexts, targetsIn, type AccessCheck } from "./render";
import { saveInSession, type QuerySession } from "./sessions";

export type StoredBlock =
  | { kind: "heading" | "paragraph"; text: string }
  | { kind: "list"; items: string[] }
  | {
      kind: "table";
      columns: { label: string; align?: "right" }[];
      rows: string[][];
      truncated?: boolean;
    };

export interface StoredView {
  title: string;
  blocks: StoredBlock[];
}

/** Opening a view reads each record once; this keeps that bounded. */
const MAX_RECORDS = 1000;
const MAX_STORED_CHARS = 400_000;

/**
 * Drops characters nobody can see. Some reverse the reading direction and
 * could make our own values read as something else.
 */
export function visible(text: string): string {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
    ""
  );
}

/** Applies a function to every text, in a fixed order. */
function mapTexts<T>(view: StoredView, f: (text: string) => T) {
  return {
    title: f(view.title),
    blocks: view.blocks.map((block) => {
      switch (block.kind) {
        case "heading":
        case "paragraph":
          return { kind: block.kind, text: f(block.text) };
        case "list":
          return { kind: block.kind, items: block.items.map(f) };
        case "table":
          return {
            kind: block.kind,
            // Titles take no handles; the page has no place for a value there.
            columns: block.columns,
            rows: block.rows.map((row) => row.map(f)),
            ...(block.truncated ? { truncated: true } : {}),
          };
      }
    }),
  };
}

function textsOf(view: StoredView): string[] {
  const texts: string[] = [];
  mapTexts(view, (text) => texts.push(text));
  return texts;
}

export function checkView(input: StoredView, session: QuerySession): StoredView {
  const view = mapTexts(input, visible) as StoredView;
  for (const block of view.blocks) {
    if (block.kind !== "table") continue;
    block.columns = block.columns.map((c) => ({ ...c, label: visible(c.label) }));
    if (block.rows.some((row) => row.length !== block.columns.length)) {
      throw new ToolInputError("Every table row needs exactly one cell per column.");
    }
  }
  const targets = [...targetsIn(textsOf(view), session.codec).values()];
  if (targets.includes(null)) {
    throw new ToolInputError(
      "The view contains a handle that this session did not issue. Copy handles unchanged, " +
        "from results of the same session, with a space around each."
    );
  }
  if (new Set(targets.map((t) => t!.path)).size > MAX_RECORDS) {
    throw new ToolInputError(`A view can show at most ${MAX_RECORDS} different records.`);
  }
  if (JSON.stringify(view).length > MAX_STORED_CHARS) {
    throw new ToolInputError("The view is too large. Save it in several parts.");
  }
  return view;
}

export async function saveView(view: StoredView, session: QuerySession): Promise<string> {
  return saveInSession(mcpCollections().views, session, { content: JSON.stringify(view) });
}

/** The view with current values, for our own page. */
export async function resolveView(
  view: StoredView,
  session: QuerySession,
  check: AccessCheck
): Promise<{ title: McpTextPart[]; blocks: McpViewBlock[] }> {
  const parts = await resolveTexts(textsOf(view), session.codec, check);
  let next = 0;
  const resolved = mapTexts(view, () => parts[next++]);
  return {
    title: resolved.title,
    blocks: resolved.blocks.map((block): McpViewBlock => {
      if (block.kind !== "table") return block as McpViewBlock;
      const { columns, rows, truncated } = block;
      return { kind: "table", table: { columns, rows, ...(truncated ? { truncated } : {}) } };
    }),
  };
}
