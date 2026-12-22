// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { ConnectPage } from "@/components/mcp/connect-page"

export const Route = createFileRoute("/_authenticated/connect/$requestId")({
  component: ConnectPageRoute,
})

function ConnectPageRoute() {
  const { requestId } = Route.useParams()
  return <ConnectPage key={requestId} requestId={requestId} />
}
