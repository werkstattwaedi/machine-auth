// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createRootRoute, Outlet } from "@tanstack/react-router"
import { FirebaseProvider } from "@modules/lib/firebase-context"
import { AuthProvider } from "@modules/lib/auth"
import { Toaster } from "@modules/components/ui/sonner"
import { MarkerIO } from "@modules/components/marker-io"
import { ClientVersionGate } from "@modules/lib/client-version"
import { TOASTS_ABOVE_FOOTER } from "@modules/lib/toast-clearance"
import { auth, db, functions } from "@modules/lib/firebase"
import { BridgeNfcRouter } from "@/components/bridge-nfc-router"
import { KioskElevationProvider } from "@/components/checkout/kiosk-elevation-dialog"
import { KioskAccountIdleWatcher } from "@/components/account/kiosk-account-idle-watcher"
import { OfflineCover } from "@/components/checkout/offline-cover"
import { KioskStatusReporter } from "@/components/kiosk-status-reporter"
import { KioskKeepWarm } from "@/components/kiosk-keep-warm"
import { KioskPcGate } from "@/components/kiosk-pc-gate"

export const Route = createRootRoute({
  component: RootLayout,
})

function RootLayout() {
  return (
    <FirebaseProvider value={{ db, auth, functions }}>
      <AuthProvider>
        {/* Kiosk step-up dialog + member-area idle watcher (ADR-0041) sit
            above the route tree: the wizard opens the dialog, the account
            routes are watched. Both are inert outside a kiosk session. */}
        <KioskElevationProvider>
          <BridgeNfcRouter />
          <KioskAccountIdleWatcher />
          <OfflineCover />
          <KioskStatusReporter />
          <KioskKeepWarm />
          {/* Shared terminal PC browser: hand over to the kiosk app instead
              of running the web checkout there. */}
          <KioskPcGate>
            <Outlet />
          </KioskPcGate>
          {/* In the app's font; sonner brings the system's. */}
          <Toaster {...TOASTS_ABOVE_FOOTER} className="toaster group font-body!" />
          <ClientVersionGate />
          <MarkerIO app="checkout" />
        </KioskElevationProvider>
      </AuthProvider>
    </FirebaseProvider>
  )
}
