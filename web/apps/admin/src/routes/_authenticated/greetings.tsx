// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Grüsse — what the kiosk's greeting screen says to whom (#872): the rules,
// their pictures, a preview and the settings.

import { createFileRoute, Outlet } from "@tanstack/react-router"
import { GreetingContentProvider } from "@/components/greeting/greeting-content"

export const Route = createFileRoute("/_authenticated/greetings")({
  component: () => (
    <GreetingContentProvider>
      <Outlet />
    </GreetingContentProvider>
  ),
})
