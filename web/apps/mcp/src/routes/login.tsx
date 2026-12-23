// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute } from "@tanstack/react-router"
import { MCP_PAGE_PATHS } from "@oww/shared"
import { safeReturnPath } from "@modules/lib/return-path"
import { SignInPage } from "@/components/sign-in-page"

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => ({
    redirect: safeReturnPath(search.redirect),
  }),
  component: SignInRoute,
})

function SignInRoute() {
  const { redirect } = Route.useSearch()
  return <SignInPage target={redirect ?? MCP_PAGE_PATHS.connections} />
}
