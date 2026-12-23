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

/** What runtime.js keeps a script from making. */
const BANNED = "link, meta, base, iframe, frame, object, embed"

/**
 * The document for the frame: our runtime with the data, then Claude's HTML.
 *
 * Only the scripts in here run. frame.html allows inline scripts, and that
 * would include `<img onerror>` in a name somebody has typed into our forms, as
 * soon as Claude's code puts it on the page as HTML. So this adds a policy with
 * a nonce for the scripts Claude wrote, which are known before any data is.
 */
export function frameDocument(page: McpPage, labels: ReadonlyMap<string, string>): string {
  const nonce = crypto.randomUUID()
  // Parsed here, nothing of it runs or loads. "shadowrootmode": the runtime
  // could not look into such an element.
  const doc = new DOMParser().parseFromString(
    page.html.replace(/shadowrootmode/gi, "data-off"),
    "text/html",
  )
  const clean = (root: ParentNode) => {
    root.querySelectorAll(BANNED).forEach((banned) => banned.remove())
    root.querySelectorAll("script").forEach((script) => {
      // Not code but addresses the browser may load ahead of a click.
      if (/speculationrules/i.test(script.type)) script.remove()
      else script.setAttribute("nonce", nonce)
    })
    root.querySelectorAll("template").forEach((template) => clean(template.content))
  }
  clean(doc)
  // So that a script at the start of a fragment finds document.body.
  doc.body.prepend(...doc.head.childNodes)

  // With "<" escaped, no value can end the script and be read as HTML.
  const input = JSON.stringify({ data: page.data, labels: Object.fromEntries(labels) }).replace(
    /</g,
    "\\u003c",
  )
  doc.documentElement.lang ||= "de"
  doc.head.innerHTML =
    `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'; ` +
    `trusted-types default; require-trusted-types-for 'script'">` +
    "<style>body{margin:16px;font-family:system-ui,sans-serif}</style>" +
    `<script nonce="${nonce}">(()=>{${runtime}\nowwRuntime(${input})})()</script>`
  return `<!doctype html>${doc.documentElement.outerHTML}`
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
  // Hidden values have a label, too, but are no record one could select.
  if (!handles.every((h) => labels.has(h) && !h.startsWith("hidden_"))) return null
  return [...new Set<string>(handles)]
}
