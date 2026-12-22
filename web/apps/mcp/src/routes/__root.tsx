// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createRootRoute, Outlet } from "@tanstack/react-router"
import { FirebaseProvider } from "@modules/lib/firebase-context"
import { AuthProvider } from "@modules/lib/auth"
import { Toaster } from "@modules/components/ui/sonner"
import { ClientVersionGate } from "@modules/lib/client-version"
import { auth, db, functions } from "@modules/lib/firebase"

export const Route = createRootRoute({
  component: RootLayout,
})

// Without the Marker.io widget of the other apps: it is a script from
// elsewhere that takes pictures of the page, and these show real names next
// to what Claude made (ADR-0055).
function RootLayout() {
  return (
    <FirebaseProvider value={{ db, auth, functions }}>
      <AuthProvider>
        <Outlet />
        <Toaster />
        <ClientVersionGate />
      </AuthProvider>
    </FirebaseProvider>
  )
}
