// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** What goes into the sandboxed frame, and what may come out (ADR-0055). */

import { MCP_PAGE_LIMITS, type McpPage, type McpPageCell } from "@oww/shared"
import runtime from "./runtime.js?raw"

/** Every handle the page was given, with the name to show for it. */
export function pageLabels(page: Pick<McpPage, "data" | "labels">): Map<string, string> {
  const labels = new Map(Object.entries(page.labels))
  const visit = (cell: McpPageCell) => {
    if (cell === null || typeof cell !== "object") return
    const { handle, label } = cell as Record<string, unknown>
    if (typeof handle === "string" && typeof label === "string") labels.set(handle, label)
    else Object.values(cell).forEach(visit)
  }
  for (const table of Object.values(page.data)) table.rows.forEach(visit)
  return labels
}

/** The document for the frame: our runtime with the data, then Claude's HTML. */
export function frameDocument(page: McpPage, labels: ReadonlyMap<string, string>): string {
  // With "<" escaped, no value can end the script and be read as HTML.
  const input = JSON.stringify({ data: page.data, labels: Object.fromEntries(labels) }).replace(
    /</g,
    "\\u003c",
  )
  return (
    '<!doctype html><html lang="de"><meta charset="utf-8">' +
    "<style>body{margin:16px;font-family:system-ui,sans-serif}</style>" +
    `<script>(()=>{${runtime}\nowwRuntime(${input})})()</script>` +
    // So that a script at the start of a fragment finds document.body. A whole
    // document fits in here too: the parser skips its <head>, not what is in it.
    "<body>" +
    // See the end of runtime.js.
    page.html.replace(/shadowrootmode/gi, "data-off")
  )
}

/**
 * The handles in a message from the frame, or null. Claude's code can send
 * anything, a name included, so only handles we gave to the page pass, and
 * nothing beside them.
 */
export function selectionFrom(
  message: unknown,
  labels: ReadonlyMap<string, string>,
): string[] | null {
  if (typeof message !== "object" || message === null) return null
  const { type, handles, ...rest } = message as Record<string, unknown>
  if (type !== "oww:select" || !Array.isArray(handles) || Object.keys(rest).length > 0) return null
  if (handles.length > MCP_PAGE_LIMITS.selection) return null
  if (!handles.every((handle) => labels.has(handle))) return null
  return [...new Set<string>(handles)]
}
