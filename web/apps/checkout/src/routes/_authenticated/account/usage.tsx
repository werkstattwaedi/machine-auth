// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute, redirect } from "@tanstack/react-router"

// The bills page's address until 2026-12; people have it bookmarked.
export const Route = createFileRoute("/_authenticated/account/usage")({
  beforeLoad: () => {
    throw redirect({ to: "/account/bills", replace: true })
  },
})
