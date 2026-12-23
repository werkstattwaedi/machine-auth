// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { QueryPage } from "@/components/query-page"

export const Route = createFileRoute("/_authenticated/queries/$queryId")({
  component: QueryPageRoute,
})

function QueryPageRoute() {
  const { queryId } = Route.useParams()
  return <QueryPage key={queryId} queryId={queryId} />
}
