// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { LinkAccountPage } from "@modules/components/auth"
import { recallReturnPath } from "@modules/lib/return-path"

export const Route = createFileRoute("/link-account")({
  component: AdminLinkAccountPage,
})

function AdminLinkAccountPage() {
  const [target] = useState(() => recallReturnPath() ?? "/users")
  return <LinkAccountPage defaultRedirect={target} subtitle="Administration" />
}
