// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** A page Claude saved, with the real values in place of handles (ADR-0055). */

import { formatDate, formatDateTime } from "@modules/lib/format"
import { Card, CardContent } from "@modules/components/ui/card"
import { PageHeader } from "@modules/components/page-header"
import { useMcpLoad } from "@/lib/mcp-call"
import { McpBlocks, McpText } from "./mcp-content"
import { McpExpired, McpPageState } from "./mcp-page-state"

export function ViewPage({ viewId }: { viewId: string }) {
  const { loaded, reload } = useMcpLoad("mcpGetView", { viewId })
  return (
    <McpPageState
      loaded={loaded}
      reload={reload}
      expired={
        <McpExpired
          title="Diese Ansicht ist nicht mehr verfügbar"
          next="Lass sie von Claude neu erstellen."
        />
      }
    >
      {(view) => (
        <div>
          <PageHeader title={<McpText parts={view.title} />} />
          <Card>
            <CardContent>
              <McpBlocks blocks={view.blocks} />
            </CardContent>
          </Card>
          <p className="mt-4 text-sm text-muted-foreground">
            Von Claude erstellt am {formatDateTime(new Date(view.createdAtMs))} · verfügbar bis{" "}
            {formatDate(new Date(view.expiresAtMs))}
          </p>
        </div>
      )}
    </McpPageState>
  )
}
