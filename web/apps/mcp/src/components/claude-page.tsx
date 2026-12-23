// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A page Claude saved, with the data as it is now (ADR-0055). Everything
 * around the frame is ours: who made it, what was read, and the only way back
 * to Claude.
 */

import { useCallback, useMemo, useState } from "react"
import { Check, Loader2, RefreshCw } from "lucide-react"
import { MCP_PAGE_LIMITS, type McpPage, type McpTextPart } from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { formatDate, formatDateTime } from "@modules/lib/format"
import { Button } from "@modules/components/ui/button"
import { PageHeader } from "@modules/components/page-header"
import { pageLabels } from "@/frame/document"
import { MCP_MESSAGE_CODES, mcpCall, useMcpLoad } from "@/lib/mcp-call"
import { BackToClaude, McpText } from "./mcp-content"
import { McpExpired, McpPageState } from "./mcp-page-state"
import { PageFrame } from "./page-frame"

export function ClaudePage({ pageId }: { pageId: string }) {
  const { loaded, reload } = useMcpLoad("mcpGetPage", { pageId })
  return (
    <McpPageState
      loaded={loaded}
      reload={reload}
      expired={
        <McpExpired
          title="Diese Seite ist nicht mehr verfügbar"
          next="Lass sie von Claude neu erstellen."
        />
      }
    >
      {(page) => <Page page={page} reload={reload} />}
    </McpPageState>
  )
}

function Page({ page, reload }: { page: McpPage; reload: () => void }) {
  const functions = useFunctions()
  const labels = useMemo(() => pageLabels(page), [page])
  /** Undefined until the page selects something: most pages never do. */
  const [selected, setSelected] = useState<string[] | null>()
  /** What Claude has; the same array as `selected` until that changes. */
  const [sent, setSent] = useState<string[] | null>(null)
  const onSelect = useCallback((handles: string[] | null) => setSelected(handles), [])
  const send = useAsyncMutation<unknown>({
    context: "mcp.sendSelection",
    errorMessage: "Das Übergeben hat nicht geklappt. Bitte erneut versuchen.",
    serverMessageCodes: MCP_MESSAGE_CODES,
  })

  const handOver = async () => {
    if (!selected) return
    try {
      await send.mutate(() =>
        mcpCall(functions, "mcpSendSelection", { pageId: page.pageId, handles: selected }),
      )
      setSent(selected)
    } catch {
      // The hook has shown the reason.
    }
  }

  return (
    <div>
      <PageHeader
        title={<McpText parts={titleParts(page.title, labels)} />}
        action={
          <Button variant="outline" size="sm" onClick={reload}>
            <RefreshCw />
            Neu laden
          </Button>
        }
      />
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 text-sm">
        <p>
          <span className="font-bold">Von Claude erstellt</span>
          <span className="text-muted-foreground">
            {" "}
            · Daten vom {formatDateTime(new Date(page.readAtMs))}
          </span>
        </p>
        {page.canSelect && selected !== undefined && (
          <div className="flex items-center gap-3">
            <span aria-live="polite" className="flex items-center gap-1 tabular-nums">
              {selected ? (
                <>
                  {sent === selected && <Check className="size-4 text-cog-teal-dark" aria-hidden />}
                  {selected.length} {sent === selected ? "übergeben" : "ausgewählt"}
                </>
              ) : (
                `Auswahl ungültig (höchstens ${MCP_PAGE_LIMITS.selection})`
              )}
            </span>
            <Button
              size="sm"
              disabled={!selected?.length || sent === selected || send.loading}
              onClick={() => void handOver()}
            >
              {send.loading && <Loader2 className="animate-spin" />}
              An Claude übergeben
            </Button>
          </div>
        )}
      </div>
      {Object.values(page.data).some((table) => table.truncated) && (
        <p className="mb-3 text-sm font-medium">Unvollständig: Es gibt mehr Einträge.</p>
      )}
      {sent && sent === selected && <BackToClaude>Schreib dort «fertig».</BackToClaude>}
      <PageFrame page={page} labels={labels} onSelect={onSelect} />
      <div className="mt-4 space-y-1 text-sm text-muted-foreground">
        {page.sources.length > 0 && (
          <ul aria-label="Gelesene Daten">
            {page.sources.map((source, i) => (
              <li key={i}>{source}</li>
            ))}
          </ul>
        )}
        <p>
          Erstellt am {formatDateTime(new Date(page.createdAtMs))} · verfügbar bis{" "}
          {formatDate(new Date(page.expiresAtMs))}
        </p>
      </div>
    </div>
  )
}

/** Claude's title with the names our server knows, marked as ours. */
function titleParts(title: string, labels: ReadonlyMap<string, string>): McpTextPart[] {
  return title
    .split(/(hidden_[\w-]{20,}|[a-z_]+\/(?!hidden_)[\w-]{20,}(?:\/items\/[\w-]{20,})?)/)
    .filter(Boolean)
    .map((part) => {
      const label = labels.get(part)
      return label === undefined ? { text: part } : { text: label, real: true }
    })
}
