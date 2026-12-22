// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect } from "react"
import { createFileRoute } from "@tanstack/react-router"
import {
  AuthenticatedLayout,
  type AuthenticatedLayoutNavItem,
} from "@modules/components/authenticated-layout"
import type { AppMenuEntry } from "@modules/components/app-header/app-menu"
import { useAuth } from "@modules/lib/auth"
import { LookupProvider } from "@modules/lib/lookup"
import { MCP_PAGE_PATHS } from "@oww/shared"
import { forgetReturnPath } from "@modules/lib/return-path"
import {
  ClipboardList,
  Cpu,
  FileText,
  Hand,
  History,
  Package,
  Plug,
  Receipt,
  Server,
  Users,
} from "lucide-react"

export const Route = createFileRoute("/_authenticated")({
  component: AdminAuthenticatedLayout,
})

// Workflow-first nav: the four workspaces an admin starts a task in,
// then the shared secondary tables (deep-link targets). The nav does NOT
// mirror the database — supporting entities (memberships, permissions,
// terminals, price lists) live inside their workspace.
const navItems: AuthenticatedLayoutNavItem[] = [
  { to: "/users", label: "Personen", icon: Users },
  { to: "/machines", label: "Maschinen", icon: Cpu },
  { to: "/materials", label: "Inventar", icon: Package },
  { to: "/invoices", label: "Rechnungen", icon: Receipt },
  { to: "/visits", label: "Besuche", icon: ClipboardList },
  { to: "/usages", label: "Nutzungen", icon: History },
  { to: "/greetings", label: "Grüsse", icon: Hand },
  { to: "/audit", label: "Audit-Log", icon: FileText },
  // What runs where right now (ADR-0045 phase 3).
  { to: "/versions", label: "Versionen", icon: Server },
]

// About the account and not about the workshop, so it sits in the header menu
// next to the sign-out. `helpItems` is the slot both the desktop menu and the
// phone's sheet show.
const accountItems: AppMenuEntry[] = [
  { to: MCP_PAGE_PATHS.connections, label: "Verbundene Apps", icon: Plug },
]

function AdminAuthenticatedLayout() {
  const { user } = useAuth()
  // Signed in and arrived: the next sign-in must not lead here again.
  useEffect(() => {
    if (user) forgetReturnPath()
  }, [user])
  return (
    <AuthenticatedLayout
      navItems={navItems}
      helpItems={accountItems}
      gate={{ kind: "admin" }}
      wrapper={LookupProvider}
      // No version or environment label in the chrome (#729): "Problem
      // melden" sits in the header menu, the version on /versions.
    />
  )
}
