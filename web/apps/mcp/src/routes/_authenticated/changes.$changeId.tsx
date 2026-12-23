// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { ChangePage } from "@/components/change-page"

export const Route = createFileRoute("/_authenticated/changes/$changeId")({
  component: ChangePageRoute,
})

function ChangePageRoute() {
  const { changeId } = Route.useParams()
  return <ChangePage key={changeId} changeId={changeId} />
}
