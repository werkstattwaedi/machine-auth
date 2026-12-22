// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The apps this account has let in (ADR-0055), each to be disconnected. */

import { useState } from "react"
import { Plug } from "lucide-react"
import type { McpConnection } from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { formatDate, formatDateTime } from "@modules/lib/format"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { EmptyState } from "@modules/components/empty-state"
import { Button } from "@modules/components/ui/button"
import { Card } from "@modules/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@modules/components/ui/table"
import { PageHeader } from "@modules/components/page-header"
import { MCP_MESSAGE_CODES, mcpCall, useMcpLoad } from "@/lib/mcp-call"
import { McpPageState } from "./mcp-page-state"

const NO_PAYLOAD = {}

export function ConnectionsPage() {
  const functions = useFunctions()
  const { loaded, reload } = useMcpLoad("mcpListConnections", NO_PAYLOAD)
  const [leaving, setLeaving] = useState<McpConnection | null>(null)
  const disconnect = useAsyncMutation({
    context: "admin.mcpDisconnect",
    successMessage: "Verbindung getrennt",
    errorMessage: "Die Verbindung konnte nicht getrennt werden.",
    serverMessageCodes: MCP_MESSAGE_CODES,
  })

  const onDisconnect = async () => {
    if (!leaving) return
    await disconnect
      .mutate(async () => {
        await mcpCall(functions, "mcpDisconnect", { grantId: leaving.grantId })
      })
      .catch(() => undefined)
    setLeaving(null)
    // After a failure too: the connection may be gone already.
    reload()
  }

  return (
    <div>
      <PageHeader title="Verbundene Apps" />
      <McpPageState loaded={loaded} reload={reload}>
        {({ connections }) =>
          connections.length === 0 ? (
            <EmptyState icon={Plug} title="Keine App verbunden" />
          ) : (
            <Card className="px-4 py-2">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>App</TableHead>
                    <TableHead>Zugriff geht an</TableHead>
                    <TableHead>Verbunden seit</TableHead>
                    <TableHead>Zuletzt benutzt</TableHead>
                    <TableHead>Gültig bis</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {connections.map((connection) => (
                    <TableRow key={connection.grantId}>
                      <TableCell className="font-medium">{connection.clientName}</TableCell>
                      <TableCell className="font-mono">{connection.redirectHost}</TableCell>
                      <TableCell>{formatDateTime(new Date(connection.createdAtMs))}</TableCell>
                      <TableCell>
                        {connection.lastUsedAtMs === null
                          ? "–"
                          : formatDateTime(new Date(connection.lastUsedAtMs))}
                      </TableCell>
                      <TableCell>{formatDate(new Date(connection.expiresAtMs))}</TableCell>
                      <TableCell className="text-right">
                        <Button variant="outline" size="sm" onClick={() => setLeaving(connection)}>
                          Trennen
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )
        }
      </McpPageState>
      <ConfirmDialog
        open={leaving !== null}
        onOpenChange={(open) => !open && setLeaving(null)}
        title={`${leaving?.clientName ?? "App"} trennen?`}
        description="Die Abfragen und gespeicherten Ansichten dieser Verbindung werden gelöscht."
        confirmLabel="Trennen"
        destructive
        confirmDisabled={disconnect.loading}
        onConfirm={() => void onDisconnect()}
      />
    </div>
  )
}
