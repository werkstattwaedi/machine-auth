// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { LinkAccountPage } from "@modules/components/auth"
import { useAuth } from "@modules/lib/auth"
import { recallReturnPath } from "@modules/lib/return-path"

export const Route = createFileRoute("/link-account")({
  // Set by the MCP app (ADR-0055), whose sign-in needs Google linked already.
  validateSearch: (search: Record<string, unknown>): { start?: string } => ({
    start: search.start === undefined ? undefined : "1",
  }),
  component: AdminLinkAccountPage,
})

function AdminLinkAccountPage() {
  const [target] = useState(() => recallReturnPath() ?? "/users")
  const { start } = Route.useSearch()
  const { offerGoogleLink } = useAuth()
  // The page leaves at once while nothing is pending, so the wish comes first.
  // It also survives a sign-in on the way.
  const [ready, setReady] = useState(!start)
  useEffect(() => {
    if (ready) return
    offerGoogleLink()
    setReady(true)
  }, [ready, offerGoogleLink])
  if (!ready) return null
  return (
    <LinkAccountPage defaultRedirect={target} subtitle="Administration" requireSameAddress />
  )
}
