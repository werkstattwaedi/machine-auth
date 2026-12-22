// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Contract between the MCP server (functions/src/mcp) and its web app at the
 * same address (web/apps/mcp, ADR-0055): the `authCall` methods behind the approval page, the
 * connected-apps list and the two pages that show real names.
 *
 * Nothing in the responses goes to Claude. The MCP tools return their own
 * results, with handles.
 */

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
  view: (viewId: string) => `/views/${encodeURIComponent(viewId)}`,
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
  /** The request, query or view is unknown, expired or somebody else's. */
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
 * A piece of shown text. `real` marks a value our server filled in for a
 * handle, as opposed to text written by Claude.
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

/**
 * A view is structured, not Markdown or HTML: the page has nothing to parse,
 * so text from Claude cannot become a link, an image or a script.
 */
export type McpViewBlock =
  | { kind: "heading"; text: McpTextPart[] }
  | { kind: "paragraph"; text: McpTextPart[] }
  | { kind: "list"; items: McpTextPart[][] }
  | { kind: "table"; table: McpTable }

export interface McpView {
  viewId: string
  title: McpTextPart[]
  blocks: McpViewBlock[]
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
  mcpGetView: {
    request: { viewId: string }
    response: McpView
  }
}
export type McpMethod = keyof McpCallables
