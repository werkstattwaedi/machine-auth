// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { ViewPage } from "@/components/mcp/view-page"

export const Route = createFileRoute("/_authenticated/mcp/views/$viewId")({
  component: ViewPageRoute,
})

function ViewPageRoute() {
  const { viewId } = Route.useParams()
  return <ViewPage key={viewId} viewId={viewId} />
}
