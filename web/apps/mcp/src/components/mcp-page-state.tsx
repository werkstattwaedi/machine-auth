// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { ShieldX, TimerOff } from "lucide-react"
import { EmptyState } from "@modules/components/empty-state"
import { PageLoading } from "@modules/components/page-loading"
import { QueryError } from "@modules/components/query-error"
import { Button } from "@modules/components/ui/button"
import type { McpLoaded } from "@/lib/mcp-call"
import { LinkGoogle } from "./link-google"

/** What the page's request or link is no longer good for, and what to do. */
export function McpExpired({ title, next }: { title: string; next: string }) {
  return <EmptyState icon={TimerOff} title={title} description={next} />
}

/** Loading, failed, refused or expired; `children` once there is something to show. */
export function McpPageState<T>({
  loaded,
  reload,
  expired,
  children,
}: {
  loaded: McpLoaded<T>
  reload: () => void
  expired?: ReactNode
  children: (data: T) => ReactNode
}) {
  const retry = (
    <Button variant="outline" onClick={reload}>
      Erneut versuchen
    </Button>
  )
  switch (loaded.state) {
    case "loading":
      return <PageLoading />
    case "expired":
      return expired ?? null
    case "refused":
      return (
        <EmptyState
          icon={ShieldX}
          title={loaded.message}
          action={
            loaded.reason === "google-email-mismatch" && (
              <div className="flex flex-col items-center gap-2">
                <LinkGoogle />
                {retry}
              </div>
            )
          }
        />
      )
    case "error":
      return (
        <div className="space-y-3">
          <QueryError />
          {retry}
        </div>
      )
    case "ready":
      return children(loaded.data)
  }
}
