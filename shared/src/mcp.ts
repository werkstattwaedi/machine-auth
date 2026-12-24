// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Contract between the MCP server (functions/src/mcp) and its web app at the
 * same address (web/apps/mcp, ADR-0055): the `authCall` methods behind the approval page, the
 * connected-apps list and the pages that show real names.
 *
 * Nothing in the responses goes to Claude. The MCP tools return their own
 * results, with ids and names encrypted.
 */

import type { GreetingLayoutId, GreetingText } from "./greetings"

/**
 * OAuth scopes offered today. `offline_access` is what makes Claude ask for
 * a refresh token; it grants nothing by itself.
 */
export const MCP_SCOPES = ["read", "offline_access"] as const
export type McpScope = (typeof MCP_SCOPES)[number]

/** Routes of the web app. The server builds its links from these. */
export const MCP_PAGE_PATHS = {
  connect: (requestId: string) => `/connect/${encodeURIComponent(requestId)}`,
  connections: "/connections",
  query: (queryId: string) => `/queries/${encodeURIComponent(queryId)}`,
  page: (pageId: string) => `/pages/${encodeURIComponent(pageId)}`,
  change: (changeId: string) => `/changes/${encodeURIComponent(changeId)}`,
} as const

/**
 * `details.reason` of the errors a page reacts to. Any other failure is
 * shown with its (German) message.
 */
export const MCP_ERROR_REASONS = [
  /** Not signed in with Google, or for an approval not just now. */
  "google-sign-in-required",
  /** The Google address differs from the account's e-mail address. */
  "google-email-mismatch",
  /** The request, query or page is unknown, expired or somebody else's. */
  "expired",
] as const
export type McpErrorReason = (typeof MCP_ERROR_REASONS)[number]

// --- Sign-in and connections ---------------------------------------------

export interface McpAuthRequestInfo {
  requestId: string
  /** Name of the app from our own pinned list, never from the request. */
  clientName: string
  /** Where the access goes, with the port for a local one. */
  redirectHost: string
  /** The redirect stays on the person's own computer: the page warns. */
  redirectIsLocal: boolean
  scopes: McpScope[]
  /** Address of the MCP server being connected; it names the environment. */
  resource: string
  expiresAtMs: number
}

export interface McpConnection {
  grantId: string
  clientName: string
  redirectHost: string
  scopes: McpScope[]
  createdAtMs: number
  lastUsedAtMs: number | null
  /** The person approves again after this. */
  expiresAtMs: number
}

// --- Pages with real names -----------------------------------------------

/**
 * A piece of shown text. `real` marks a value our server decrypted, as
 * opposed to text written by Claude.
 */
export interface McpTextPart {
  text: string
  real?: boolean
}

export interface McpTableColumn {
  label: string
  /** Amounts and counts. */
  align?: "right"
}

export interface McpTable {
  columns: McpTableColumn[]
  /** One entry per column. An empty value has no parts. */
  rows: McpTextPart[][][]
  /** Rows were left out because the result is limited in size. */
  truncated?: boolean
}

/** Limits both sides of a page by Claude check. */
export const MCP_PAGE_LIMITS = {
  htmlBytes: 512 * 1024,
  queries: 10,
  /** Handles in one selection. */
  selection: 500,
} as const

/** A person or record: its current name, and its handle for a selection. */
export interface McpPageRecord {
  label: string
  handle: string
}

/**
 * A date is an ISO string with its zone. A field with several parts is a
 * list or an object of cells, in the same shape as `query_data` returns it.
 */
export type McpPageCell =
  | string
  | number
  | boolean
  | null
  | McpPageRecord
  | McpPageCell[]
  | { [part: string]: McpPageCell }

export interface McpPageColumn {
  /** Its Firestore name, or "id" for the record itself, which is first. */
  name: string
  /** German column title. */
  label: string
  /** "hidden": a value Claude only gets encrypted, such as an address. */
  type: "text" | "number" | "boolean" | "date" | "record" | "list" | "object" | "hidden"
  /** German words for the codes in this column, e.g. overdue → überfällig. */
  values?: Readonly<Record<string, string>>
}

export interface McpPageTable {
  columns: McpPageColumn[]
  /** One cell per column. */
  rows: McpPageCell[][]
  /** Rows are missing because the result is limited in size. */
  truncated: boolean
}

/** A page Claude wrote, with the data our server read for the viewer. */
export interface McpPage {
  pageId: string
  /** By Claude, with real values in place of what was encrypted. */
  title: McpTextPart[]
  /** By Claude. Only for the sandboxed frame, never for our own document. */
  html: string
  data: Record<string, McpPageTable>
  /** What each handle or hidden value in `html` stands for. */
  labels: Record<string, string>
  /** What each query reads, in German, written by the server. */
  sources: string[]
  /** Only the account that saved the page can send a selection. */
  canSelect: boolean
  readAtMs: number
  createdAtMs: number
  expiresAtMs: number
}

export interface McpQueryPage {
  queryId: string
  /** What Claude asks, in its own words. */
  title: string
  /** Everything the query will read, written by the server in German. */
  description: string
  /** The blank to fill in. Only a person can be asked for so far. */
  blank: { kind: "person"; label: string }
  expiresAtMs: number
  /** The filled-in query with real names; null while it waits. */
  result: McpQueryPageResult | null
}

export interface McpQueryPageResult {
  /** Who the person chose. */
  filledWith: string
  /** Tells two people of the same name apart. */
  filledWithEmail: string | null
  table: McpTable
}

// --- Changes ---------------------------------------------------------------

/** One changed field. Null where there is no value. */
export interface McpChangeRow {
  label: string
  before: string | null
  after: string | null
}

export interface McpChangeRecord {
  title: string
  kind: "create" | "update" | "delete"
  rows: McpChangeRow[]
  /** No longer offered afterwards, though it stays. */
  off?: true
}

/** What a changed greeting or picture looks like at the kiosk. */
export type McpChangePreview =
  | {
      kind: "greeting"
      layout: GreetingLayoutId
      /** With their placeholders. */
      texts: GreetingText[]
      dayNumber: number
      svg: string | null
      tint: string
    }
  | { kind: "picture"; svg: string; tint: string }

export interface McpChangeItem {
  index: number
  /** Ours, e.g. «Gruss ändern». */
  label: string
  selected: boolean
  /** Others it builds on: without one of them it can't be selected. */
  needs: number[]
  records: McpChangeRecord[]
  /** What it leads to; also ours. */
  effects: McpTextPart[][]
  /** Why it can't be done or, once applied, what of it went wrong. */
  problem: McpTextPart[] | null
  preview: McpChangePreview | null
  /** The effects say it all. */
  recordsAreDetails?: true
}

/** A change Claude prepared, for the person who decides about it (ADR-0057). */
export interface McpChange {
  changeId: string
  /** By Claude. */
  title: string
  status: "proposed" | "applied" | "undone"
  /** Once applied, only those that were. */
  items: McpChangeItem[]
  problems: McpTextPart[][]
  applicable: boolean
  /** Whether it can be taken back once applied. */
  canUndo: boolean
  /** Goes back with «Anwenden»: names exactly what is shown here. */
  fingerprint: string | null
  /** Not applied, because the result is no longer the one that was shown. */
  outdated?: true
  appliedBy: string | null
  appliedAtMs: number | null
  undoneBy: string | null
  undoneAtMs: number | null
  /** Until then it can be applied or, once applied, undone. */
  expiresAtMs: number
}

// --- Methods of `authCall` ------------------------------------------------

export interface McpCallables {
  mcpGetAuthRequest: {
    request: { requestId: string }
    response: McpAuthRequestInfo
  }
  /** Both answers send the browser back to the app that asked. */
  mcpApproveAuthRequest: {
    request: { requestId: string }
    response: { redirectUrl: string }
  }
  mcpDenyAuthRequest: {
    request: { requestId: string }
    response: { redirectUrl: string }
  }
  mcpListConnections: {
    request: Record<string, never>
    response: { connections: McpConnection[] }
  }
  mcpDisconnect: {
    request: { grantId: string }
    response: { ok: true }
  }
  mcpGetQuery: {
    request: { queryId: string }
    response: McpQueryPage
  }
  mcpFillQuery: {
    request: { queryId: string; userId: string }
    response: McpQueryPage
  }
  mcpGetPage: {
    request: { pageId: string }
    response: McpPage
  }
  /** Replaces the last selection. Claude reads it with `get_selection`. */
  mcpSendSelection: {
    request: { pageId: string; handles: string[] }
    response: { ok: true }
  }
  /** `skip`: the operations that are not selected. */
  mcpGetChange: {
    request: { changeId: string; skip?: number[] }
    response: McpChange
  }
  mcpApplyChange: {
    request: { changeId: string; skip: number[]; fingerprint: string }
    response: McpChange
  }
  mcpUndoChange: {
    request: { changeId: string }
    response: McpChange
  }
}
export type McpMethod = keyof McpCallables
