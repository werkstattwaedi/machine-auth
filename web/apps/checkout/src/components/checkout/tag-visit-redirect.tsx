// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useRef } from "react"
import { useLocation, useNavigate } from "@tanstack/react-router"
import { useWizardContext } from "./wizard-context"
import { openCheckoutLanding } from "./wizard-gate"

/**
 * Forward a person who got identified on /checkin and has an open checkout
 * from an earlier day to /checkout (stale banner) — mirroring what the "/"
 * RootDispatcher does for typed entries (`openCheckoutLanding`). Today's
 * checkout stays on /checkin, which is where a running visit is picked up.
 *
 * Kiosk badge taps land directly on /checkin (issue #420 — routing via "/"
 * would double-verify the tag and trip the SDM replay defense), and so does
 * the sign-in embedded in it, on any device; neither passes "/".
 *
 * The decision is one-shot per identified user, taken when the
 * open-checkout subscription first resolves after identification:
 *   - it never re-fires for a checkout the user creates afterwards on this
 *     terminal ("Besuch starten" must stay on /checkin under its dialog),
 *   - and it doesn't bounce the user back when they deliberately navigate
 *     to /checkin later in the same session.
 */
export function TagVisitRedirect(): null {
  const {
    identifiedUserRef,
    openCheckout,
    openCheckoutLoading,
    picc,
    cmac,
    kiosk,
  } = useWizardContext()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const decidedForUserRef = useRef<string | null>(null)

  useEffect(() => {
    if (!identifiedUserRef) return
    // Wait for the principal-scoped query's first snapshot — deciding while
    // it loads would misread "still loading" as "no open checkout".
    if (openCheckoutLoading) return
    if (decidedForUserRef.current === identifiedUserRef.id) return
    decidedForUserRef.current = identifiedUserRef.id

    if (!openCheckout) return
    if (!pathname.startsWith("/checkin")) return
    const to = openCheckoutLanding(openCheckout)
    if (to === "/checkin") return

    // Preserve the tag/kiosk params like the RootDispatcher does on its
    // redirects, so the wizard layer keeps the same search contract.
    const search: { picc?: string; cmac?: string; kiosk?: string } = {}
    if (picc) search.picc = picc
    if (cmac) search.cmac = cmac
    if (kiosk) search.kiosk = ""

    navigate({ to, search, replace: true })
  }, [
    identifiedUserRef,
    openCheckout,
    openCheckoutLoading,
    pathname,
    picc,
    cmac,
    kiosk,
    navigate,
  ])

  return null
}
