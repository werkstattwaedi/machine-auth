// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { registerCheckinScreen } from "./kiosk-session-guard"
import { useWizardContext } from "./wizard-context"

/**
 * How long a second badge's tap waits for the pending visit's write. A write
 * that never settles (Firestore unreachable) must not swallow the tap: the
 * kiosk would stay stuck until the idle reset.
 */
export const START_HANDOFF_TIMEOUT_MS = 8_000
/** How long a start may take before the person is told that it hasn't
 * happened yet; they would walk off believing it had. */
export const START_SLOW_MS = 4_000
const START_SLOW_TOAST_ID = "kiosk-start-slow"
const tellNotStarted = () =>
  toast.error("Dein Besuch ist noch nicht gestartet – keine Verbindung zum Server.", {
    id: START_SLOW_TOAST_ID,
    duration: Infinity,
    // At the top: below, the newcomers' line would go on under it.
    position: "top-center",
  })

class StartStalledError extends Error {}

/**
 * - `started`: the caller now frees the kiosk.
 * - `handedOff`: started, but a second badge has taken over the reset.
 * - `failed`: already toasted (ADR-0025); another start may be tried.
 * - `ignored`: nothing done — a start is under way, or it isn't known yet
 *   whether the person has a visit open.
 */
export type StartOutcome = "started" | "handedOff" | "failed" | "ignored"

export interface StartVisitScreen {
  /** The screen in front: it answers for the kiosk when a badge is tapped. */
  active: boolean
  /** "Besuch starten" is about to press itself. */
  countdownRunning?: boolean
  /** An identified person is here and has started nothing (KIO-6). */
  unstarted: boolean
  /** The greeting's wall is up; a second badge keeps it. */
  onGreeting?: boolean
  /** Its colour, for the address. */
  wall?: string
  /** A second badge starts the pending visit, and may fail to. */
  onHandOff?: () => void
  onHandOffFailed?: () => void
}

/**
 * Starting a visit at the kiosk, for the greeting screen and the check-in
 * (#872). One write per screen: the countdown, the button and a second
 * badge's tap (BridgeNfcRouter → startPendingVisit) all share it.
 */
export function useStartVisit(screen: StartVisitScreen) {
  const ctx = useWizardContext()
  const { active } = screen
  const firstName =
    ctx.identifiedFirstName ??
    (ctx.persons.find((p) => p.userId === ctx.identifiedUserRef?.id)
      ?.firstName.trim() ||
      null)

  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const writeRef = useRef<Promise<void> | null>(null)
  const handedOffRef = useRef(false)
  // A write that outlived START_HANDOFF_TIMEOUT_MS. It may still land, but
  // later taps must not join it again — they ask instead.
  const stalledRef = useRef<Promise<void> | null>(null)

  const persistVisit = useCallback((): Promise<void> => {
    if (!writeRef.current) {
      // Ticked companions are saved first, so the persisted lines carry
      // their saved person (#605). Over a purchase-only checkout the
      // persons' types make it a visit (KIO-18).
      const write = ctx
        .saveCompanions()
        .then((persons) => ctx.persistPersons({ persons }))
      writeRef.current = write
      const slow = setTimeout(tellNotStarted, START_SLOW_MS)
      const settled = () => {
        clearTimeout(slow)
        toast.dismiss(START_SLOW_TOAST_ID)
      }
      write.then(settled, () => {
        if (writeRef.current === write) writeRef.current = null
        settled()
      })
    }
    return writeRef.current
  }, [ctx])

  // Before that query has answered, a second checkout could be opened next
  // to the one that is there.
  const known = !ctx.openCheckoutLoading

  const start = useCallback(async (): Promise<StartOutcome> => {
    if (busyRef.current || !known) return "ignored"
    busyRef.current = true
    setBusy(true)
    try {
      await persistVisit()
      return handedOffRef.current ? "handedOff" : "started"
    } catch {
      busyRef.current = false
      setBusy(false)
      return "failed"
    }
  }, [known, persistVisit])

  const handOff = async (): Promise<string | null> => {
    handedOffRef.current = true
    screen.onHandOff?.()
    const write = persistVisit()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        write,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new StartStalledError()),
            START_HANDOFF_TIMEOUT_MS,
          )
        }),
      ])
    } catch (err) {
      // Not handed off after all: should the write still land, whoever
      // pressed start resets the kiosk as usual.
      handedOffRef.current = false
      if (err instanceof StartStalledError) {
        stalledRef.current = write
      }
      screen.onHandOffFailed?.()
      throw err
    } finally {
      clearTimeout(timer)
    }
    return firstName
  }

  // What the router asks for at tap time, always current.
  const latest = useRef({ screen, known, firstName, handOff })
  useEffect(() => {
    latest.current = { screen, known, firstName, handOff }
  })
  useEffect(() => {
    if (!active) return
    return registerCheckinScreen({
      getState: () => {
        const { screen, known, firstName } = latest.current
        // A start in flight still counts as pending: the tap then joins
        // that write instead of asking — unless it already stalled.
        const autoStartPending =
          (!!screen.countdownRunning && known) ||
          (writeRef.current !== null && writeRef.current !== stalledRef.current)
        return {
          autoStartPending,
          onCheckinScreen: screen.unstarted && !autoStartPending,
          onGreeting: !!screen.onGreeting,
          wall: screen.onGreeting ? (screen.wall ?? "") : undefined,
          holderFirstName: firstName,
        }
      },
      startPendingVisit: () => latest.current.handOff(),
    })
  }, [active])

  return { start, busy, firstName }
}
