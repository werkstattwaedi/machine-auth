// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { ClaudePage } from "@/components/claude-page"

export const Route = createFileRoute("/_authenticated/pages/$pageId")({
  component: ClaudePageRoute,
})

function ClaudePageRoute() {
  const { pageId } = Route.useParams()
  return <ClaudePage key={pageId} pageId={pageId} />
}
