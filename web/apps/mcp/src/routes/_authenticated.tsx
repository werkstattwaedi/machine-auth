// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { Plug } from "lucide-react"
import { MCP_PAGE_PATHS } from "@oww/shared"
import type { AppMenuEntry } from "@modules/components/app-header/app-menu"
import { AuthenticatedLayout } from "@modules/components/authenticated-layout"

export const Route = createFileRoute("/_authenticated")({
  component: McpAuthenticatedLayout,
})

const menu: AppMenuEntry[] = [
  { to: MCP_PAGE_PATHS.connections, label: "Verbundene Apps", icon: Plug },
]

// The gate only decides what to show: the server checks the Google sign-in and
// the account's rights on every call.
function McpAuthenticatedLayout() {
  return <AuthenticatedLayout navItems={[]} helpItems={menu} gate={{ kind: "admin" }} />
}
