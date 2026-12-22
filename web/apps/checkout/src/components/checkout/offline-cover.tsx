// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { WifiOff } from "lucide-react"
import { GreetingWall } from "@modules/components/greeting/greeting-wall"
import { wallTint } from "@modules/components/greeting/wall-address"
import {
  isWaitingForServer,
  subscribeWaitingForServer,
} from "@modules/lib/server-reachable"
import { getKioskSessionState } from "./kiosk-session-guard"

/**
 * The kiosk's page has to be replaced and can't be, without a network. Until
 * it is back the bare wall covers all of it: the session has ended, and what
 * the last person left on the screen is nobody else's to see or use.
 */
export function OfflineCover() {
  const waiting = useSyncExternalStore(
    subscribeWaitingForServer,
    isWaitingForServer,
  )
  return waiting ? createPortal(<Cover />, document.body) : null
}

function Cover() {
  // The wall that was up seems to stay.
  const [tint] = useState(() => wallTint(getKioskSessionState().wall))
  useEffect(() => {
    // Against the keyboard, too.
    const page = document.getElementById("root")
    page?.setAttribute("inert", "")
    return () => page?.removeAttribute("inert")
  }, [])
  return (
    <div
      role="alert"
      data-testid="offline-cover"
      // Over dialogs and toasts, which may still be open.
      className="pointer-events-auto fixed inset-0 z-[1000000000] bg-background"
    >
      <GreetingWall phase="bare" tint={tint} greeting={null} greetingKey="" />
      <div className="absolute inset-x-0 top-[28vh] z-50 mx-auto flex max-w-[1000px] items-start gap-4 px-6 text-[28px] leading-snug">
        <WifiOff aria-hidden className="mt-1 size-8 shrink-0" />
        <p>
          <strong className="block font-extrabold">
            Keine Verbindung zum Server.
          </strong>
          Es geht weiter, sobald sie wieder da ist.
        </p>
      </div>
    </div>
  )
}
