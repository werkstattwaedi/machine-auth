// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { ConnectionsPage } from "@/components/mcp/connections-page"

export const Route = createFileRoute("/_authenticated/connections")({
  component: ConnectionsPageRoute,
})

function ConnectionsPageRoute() {
  return <ConnectionsPage />
}
