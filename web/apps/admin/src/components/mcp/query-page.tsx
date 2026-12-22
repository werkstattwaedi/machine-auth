// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Fills in the blank of a query Claude prepared (ADR-0055) and shows the
 * result with real names. Claude reads the same result with handles.
 */

import { useState } from "react"
import { CircleCheck, Loader2 } from "lucide-react"
import type { McpQueryPage } from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { Button } from "@modules/components/ui/button"
import { Card, CardContent } from "@modules/components/ui/card"
import { PageHeader } from "@modules/components/page-header"
import { MCP_MESSAGE_CODES, mcpCall, mcpErrorReason, useMcpLoad } from "@/lib/mcp-call"
import { McpTableView } from "./mcp-content"
import { McpExpired, McpPageState } from "./mcp-page-state"
import { PersonPicker, type PickedPerson } from "./person-picker"

const EXPIRED = (
  <McpExpired title="Diese Abfrage ist nicht mehr gültig" next="Frag Claude noch einmal." />
)

export function QueryPage({ queryId }: { queryId: string }) {
  const { loaded, reload } = useMcpLoad("mcpGetQuery", { queryId })
  return (
    <McpPageState loaded={loaded} reload={reload} expired={EXPIRED}>
      {(page) => <Query initial={page} />}
    </McpPageState>
  )
}

function Query({ initial }: { initial: McpQueryPage }) {
  const functions = useFunctions()
  const [page, setPage] = useState(initial)
  const [expired, setExpired] = useState(false)
  // A wrong pick is easy, so the server lets the person choose again.
  const [picking, setPicking] = useState(initial.result === null)
  const [picked, setPicked] = useState<PickedPerson | null>(null)
  const fill = useAsyncMutation<McpQueryPage | null>({
    context: "admin.mcpFillQuery",
    errorMessage: "Die Abfrage hat nicht geklappt. Bitte erneut versuchen.",
    serverMessageCodes: MCP_MESSAGE_CODES,
  })

  const run = async () => {
    if (!picked) return
    try {
      const filled = await fill.mutate(async () => {
        try {
          return await mcpCall(functions, "mcpFillQuery", {
            queryId: page.queryId,
            userId: picked.id,
          })
        } catch (err) {
          if (mcpErrorReason(err) === "expired") return null
          throw err
        }
      })
      if (filled) {
        setPage(filled)
        setPicked(null)
        setPicking(false)
      } else setExpired(true)
    } catch {
      // The hook has shown the reason; the choice stays for another try.
    }
  }

  if (expired) return EXPIRED

  return (
    <div className="max-w-4xl">
      <PageHeader title={page.title} />
      {(!page.result || picking) && (
        <p className="mb-6 text-sm text-muted-foreground">{page.description}</p>
      )}
      {page.result && !picking ? (
        <div className="space-y-6">
          <div
            role="status"
            className="flex items-start gap-3 rounded-md bg-cog-teal-light p-3 text-sm"
          >
            <CircleCheck className="mt-0.5 size-4 shrink-0 text-cog-teal-dark" aria-hidden />
            <p>
              <span className="font-bold">Wechsle zurück zu Claude.</span> Geht es dort nicht
              von selbst weiter, schreib «fertig».
            </p>
          </div>
          <Card>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="font-heading text-lg font-bold">{page.result.filledWith}</h2>
                  <p className="text-sm text-muted-foreground wrap-anywhere">
                    {page.result.filledWithEmail}
                  </p>
                </div>
                <Button variant="outline" size="sm" onClick={() => setPicking(true)}>
                  Andere Person wählen
                </Button>
              </div>
              <McpTableView table={page.result.table} />
            </CardContent>
          </Card>
        </div>
      ) : (
        <Card className="max-w-xl">
          <CardContent className="space-y-6">
            <PersonPicker
              label={page.blank.label}
              picked={picked}
              onPick={setPicked}
              disabled={fill.loading}
            />
            <div className="flex justify-end">
              <Button disabled={!picked || fill.loading} onClick={() => void run()}>
                {fill.loading && <Loader2 className="animate-spin" />}
                Abfrage ausführen
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
