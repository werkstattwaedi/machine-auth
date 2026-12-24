// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A change Claude prepared (ADR-0057). Everything but the title is ours: the
 * server ran the change without writing it, and shows what came of it.
 */

import { useState } from "react"
import { Loader2, TriangleAlert, Undo2 } from "lucide-react"
import type { McpChange } from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { formatDate, formatDateTime } from "@modules/lib/format"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { McpText } from "@modules/components/change-records"
import { PageHeader } from "@modules/components/page-header"
import { Button } from "@modules/components/ui/button"
import { MCP_MESSAGE_CODES, mcpCall, mcpErrorReason, useMcpLoad } from "@/lib/mcp-call"
import { ChangeItem } from "./change-item"
import { BackToClaude } from "./mcp-content"
import { McpExpired, McpPageState } from "./mcp-page-state"

const EXPIRED = (
  <McpExpired
    title="Diese Änderung ist nicht mehr verfügbar"
    next="Lass sie von Claude neu vorbereiten."
  />
)

export function ChangePage({ changeId }: { changeId: string }) {
  const { loaded, reload } = useMcpLoad("mcpGetChange", { changeId })
  return (
    <McpPageState loaded={loaded} reload={reload} expired={EXPIRED}>
      {(change) => <Change initial={change} />}
    </McpPageState>
  )
}

const plural = (n: number) => (n === 1 ? "1 Änderung" : `${n} Änderungen`)

function Change({ initial }: { initial: McpChange }) {
  const functions = useFunctions()
  const [change, setChange] = useState(initial)
  /** What the person unticked; what builds on it, the server leaves out. */
  const [skip, setSkip] = useState<number[]>([])
  const [expired, setExpired] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const preview = useStep("mcp.previewChange", "Die Auswahl konnte nicht geändert werden.")
  const apply = useStep("mcp.applyChange", "Die Änderung konnte nicht angewendet werden.")
  const undo = useStep("mcp.undoChange", "Die Änderung konnte nicht rückgängig gemacht werden.")
  const busy = preview.loading || apply.loading || undo.loading

  /** True if the server has answered. */
  const run = async (
    step: ReturnType<typeof useStep>,
    call: () => Promise<McpChange>,
  ): Promise<boolean> => {
    try {
      const next = await step.mutate(async () => {
        try {
          return await call()
        } catch (err) {
          if (mcpErrorReason(err) === "expired") return null
          throw err
        }
      })
      if (next) setChange(next)
      else setExpired(true)
      return next !== null
    } catch {
      // The hook has shown the reason.
      return false
    }
  }

  const { changeId, status, items } = change
  const toggle = async (index: number, on: boolean) => {
    const next = on ? skip.filter((i) => i !== index) : [...skip, index]
    setSkip(next)
    const done = await run(preview, () =>
      mcpCall(functions, "mcpGetChange", { changeId, skip: next }),
    )
    if (!done) setSkip(skip)
  }
  // As the server does it, so that a tick shows before its answer is here.
  const selected = new Set<number>()
  for (const { index, needs } of items) {
    if (!skip.includes(index) && needs.every((i) => selected.has(i))) selected.add(index)
  }

  // One that builds on an unticked one can't be worked out; it stays as it was.
  const shown = items.map((item, i) =>
    selected.has(item.index) || item.records.length > 0 ? item : (initial.items[i] ?? item),
  )
  const count = shown.filter(
    ({ index, records, problem }) => selected.has(index) && records.length > 0 && !problem,
  ).length

  if (expired) return EXPIRED

  return (
    <div className="max-w-5xl">
      <PageHeader
        title={change.title}
        action={
          status === "applied" && change.canUndo && (
            <Button variant="outline" disabled={busy} onClick={() => setUndoing(true)}>
              <Undo2 />
              Rückgängig
            </Button>
          )
        }
      />
      {status === "applied" && (
        <BackToClaude>Die Änderung ist angewendet. Schreib dort «fertig».</BackToClaude>
      )}
      <p className="mb-4 text-sm text-muted-foreground">{statusLine(change)}</p>
      {status === "applied" && <Problems of={change} />}
      {change.outdated && (
        <p
          role="alert"
          className="mb-4 flex items-start gap-3 rounded-md bg-oww-gold-light p-3 text-sm"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          Noch nicht angewendet: Die Daten haben sich inzwischen geändert. Hier ist der neue Stand.
        </p>
      )}

      <ul className="space-y-4">
        {shown.map((item) => (
          <li key={item.index}>
            <ChangeItem
              item={item}
              selected={status !== "proposed" || selected.has(item.index)}
              onToggle={
                status === "proposed" && items.length > 1
                  ? (on) => void toggle(item.index, on)
                  : undefined
              }
              disabled={busy || item.needs.some((i) => !selected.has(i))}
            />
          </li>
        ))}
      </ul>

      {status === "proposed" && (
        <div className="sticky bottom-0 mt-4 md:-bottom-8 flex flex-wrap items-center justify-end gap-x-4 gap-y-2 border-t bg-background py-4">
          <Problems of={change} />
          {!change.canUndo && (
            <p className="text-sm font-medium">Lässt sich nicht rückgängig machen.</p>
          )}
          <Button
            disabled={busy || !change.applicable || change.fingerprint === null}
            onClick={() =>
              void run(apply, () =>
                mcpCall(functions, "mcpApplyChange", {
                  changeId,
                  skip,
                  fingerprint: change.fingerprint!,
                }),
              ).then(() => window.scrollTo({ top: 0 }))
            }
          >
            {busy && <Loader2 className="animate-spin" />}
            {plural(count)} anwenden
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={undoing}
        onOpenChange={setUndoing}
        title="Änderung rückgängig machen?"
        confirmLabel="Rückgängig"
        onConfirm={() =>
          void run(undo, () => mcpCall(functions, "mcpUndoChange", { changeId }))
        }
      />
    </div>
  )
}

function Problems({ of: { problems } }: { of: McpChange }) {
  return problems.map((problem, i) => (
    <p key={i} role="alert" className="mr-auto text-sm text-destructive">
      <McpText parts={problem} />
    </p>
  ))
}

function useStep(context: string, errorMessage: string) {
  return useAsyncMutation<McpChange | null>({
    context,
    errorMessage,
    serverMessageCodes: MCP_MESSAGE_CODES,
  })
}

function statusLine(change: McpChange): string {
  const by = (name: string | null, atMs: number | null) =>
    `${name ? `von ${name} ` : ""}am ${atMs === null ? "–" : formatDateTime(new Date(atMs))}`
  const until = formatDate(new Date(change.expiresAtMs))
  switch (change.status) {
    case "proposed":
      return `Von Claude vorbereitet · verfügbar bis ${until}`
    case "applied":
      return `Angewendet ${by(change.appliedBy, change.appliedAtMs)}${change.canUndo ? ` · rückgängig bis ${until}` : ""}`
    case "undone":
      return `Rückgängig gemacht ${by(change.undoneBy, change.undoneAtMs)}`
  }
}
