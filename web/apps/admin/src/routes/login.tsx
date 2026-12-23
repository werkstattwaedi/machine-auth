// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { LoginPage } from "@modules/components/auth"
import { recallReturnPath, rememberReturnPath, safeReturnPath } from "@modules/lib/return-path"

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => ({
    redirect: safeReturnPath(search.redirect),
  }),
  component: AdminLoginPage,
})

function AdminLoginPage() {
  const { redirect } = Route.useSearch()
  // Without `?redirect=` this may be a second try, after a link that expired.
  const [target] = useState(() => redirect ?? recallReturnPath())
  useEffect(() => {
    if (target) rememberReturnPath(target)
  }, [target])
  return (
    <LoginPage
      defaultRedirect="/users"
      redirect={target}
      subtitle="Administration"
      googleButtonPosition="top"
    />
  )
}
