// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router"
import { toast } from "sonner"
import {
  GREETING_WALL_TIMING,
  GreetingWall,
  isWallUp,
} from "@modules/components/greeting/greeting-wall"
import { getKioskTokenUser, subscribeKioskSession } from "@modules/lib/token-auth"
import { useBridge } from "@modules/lib/use-bridge"
import { GreetingActions } from "./greeting-actions"
import {
  advanceFlow,
  initialFlow,
  showsStartScreen,
  type GreetingFlow,
} from "./greeting-flow"
import { KioskGreetingContext, NO_GREETING } from "./kiosk-greeting-context"
import { announceReset, isBadgeTakingOver } from "./page-replacement"
import { STARTED_TOAST_ID, startedNotice } from "./start-screen-messages"
import { STOPPING_EVENTS } from "./use-auto-start-countdown"
import type { StartOverHints } from "./start-over"
import { useStartVisit } from "./use-start-visit"
import { useWizardContext } from "./wizard-context"
import { openCheckoutLanding } from "./wizard-gate"

interface KioskGreetingProps {
  /** The header menu of the person being greeted. */
  menu: ReactNode
  /** The wizard's page. */
  children: ReactNode
}

/**
 * The kiosk's greeting screen (#872) over the wizard's page, which stays
 * mounted below it: the wall grows out of its badge field and goes back there.
 * Only in the kiosk app; everywhere else this is just the page.
 */
export function KioskGreeting({ menu, children }: KioskGreetingProps) {
  const bridge = useBridge()
  const { kiosk } = useWizardContext()
  // Neither changes while the page lives.
  if (!kiosk || !bridge.available) return children
  return <GreetingLayer menu={menu}>{children}</GreetingLayer>
}

function GreetingLayer({ menu, children }: KioskGreetingProps) {
  const ctx = useWizardContext()
  const { pathname } = useLocation()
  const search = useSearch({ from: "/_wizard" })
  const navigate = useNavigate()
  const tokenUser = useSyncExternalStore(
    subscribeKioskSession,
    getKioskTokenUser,
  )
  const badgeField = useRef<HTMLDivElement>(null)
  const personCard = useRef<HTMLDivElement>(null)

  const [stored, setFlow] = useState<GreetingFlow>(() =>
    initialFlow(search.wall !== undefined && !!ctx.picc),
  )
  // In render, not in an effect: the page must never show the check-in for a
  // moment between the tap and the greeting.
  const flow = advanceFlow(stored, {
    enabled: pathname.startsWith("/checkin"),
    tap: ctx.picc ?? "",
    verifying: ctx.tagAuthLoading,
    identified: ctx.identifiedByBadge,
    verified:
      !ctx.tagAuthError && !!tokenUser?.tap && tokenUser.tap === ctx.picc,
    checkoutLoading: ctx.openCheckoutLoading,
    openCheckout: ctx.openCheckout ? openCheckoutLanding(ctx.openCheckout) : null,
    greeting:
      tokenUser?.profileComplete === true ? (tokenUser.greeting ?? null) : null,
    startedBy: search.started ?? null,
  })
  if (flow !== stored) setFlow(flow)
  const { phase, greeting, countdownRunning } = flow

  const waiting = phase === "loading" || phase === "switching"
  useEffect(() => {
    if (!waiting) return
    const touched = () => setFlow((f) => ({ ...f, touched: true }))
    const options = { capture: true, passive: true }
    for (const evt of STOPPING_EVENTS) {
      window.addEventListener(evt, touched, options)
    }
    return () => {
      for (const evt of STOPPING_EVENTS) {
        window.removeEventListener(evt, touched, options)
      }
    }
  }, [waiting])

  // Farewells to the person before don't stand over the next one's greeting.
  useEffect(() => {
    if (phase !== "loading") return
    for (const { id } of toast.getToasts()) {
      if (id !== STARTED_TOAST_ID) toast.dismiss(id)
    }
  }, [phase])

  const stopCountdown = () =>
    setFlow((f) => (f.countdownRunning ? { ...f, countdownRunning: false } : f))
  const goFrom = (from: GreetingFlow["phase"], phase: GreetingFlow["phase"]) =>
    setFlow((f) => (f.phase === from ? { ...f, phase } : f))

  const { start, busy, firstName } = useStartVisit({
    active: isWallUp(phase),
    countdownRunning: phase === "greeting" && countdownRunning,
    unstarted: phase === "greeting" || phase === "visit",
    onGreeting: phase === "greeting" || phase === "switching",
    onHandOff: () =>
      setFlow((f) => ({
        ...f,
        phase: "switching",
        countdownRunning: false,
        startTried: true,
      })),
    onHandOffFailed: () => goFrom("switching", "greeting"),
  })

  // What the start screen says once the wall is back in the badge field.
  const [hints, setHints] = useState<StartOverHints>()
  const resetWith = (hints: StartOverHints) => {
    setHints(hints)
    // Not only once the wall is back: a badge tapped until then has to know.
    announceReset(hints)
  }

  const holdTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(holdTimer.current), [])
  const onStart = async () => {
    setFlow((f) => ({ ...f, countdownRunning: false, startTried: true }))
    const pressedAt = performance.now()
    if ((await start()) !== "started") return
    resetWith({ startedHint: firstName })
    // The full button stays for a moment, however quick the server was.
    const held = performance.now() - pressedAt
    holdTimer.current = setTimeout(
      // For the next person's page the wall stays.
      () => goFrom("greeting", isBadgeTakingOver() ? "switching" : "leaving"),
      Math.max(0, GREETING_WALL_TIMING.startedHold - held),
    )
  }
  const onSecondary = () => {
    if (greeting?.countdownSeconds === null) {
      resetWith({ triedHint: firstName })
      goFrom("greeting", "leaving")
    } else {
      goFrom("greeting", "visit")
    }
  }

  const onPhaseEnd = (ended: "greeting" | "leaving" | "visit" | "card") => {
    if (ended === "greeting") return
    // With hints the kiosk is reset. The wall stays `leaving` until then, or
    // the check-in would show for a moment.
    if (ended === "leaving" && hints) void ctx.startOver(hints)
    else goFrom(ended, "idle")
  }

  // Both parameters are for this one tap: gone from the address once used.
  const told = flow.startedBy !== null && search.started !== undefined
  const wallUsed = search.wall !== undefined && phase !== "switching"
  useEffect(() => {
    if (!told && !wallUsed) return
    // From the address as it is by then: the next tap may already be in it.
    void navigate({
      to: ".",
      search: (now) => ({
        ...now,
        wall: undefined,
        started:
          told && now.started === flow.startedBy ? undefined : now.started,
      }),
      replace: true,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [told, wallUsed])

  const layer = useMemo(
    () => ({
      ...NO_GREETING,
      phase,
      startScreen: showsStartScreen(phase),
      badgeField,
      personCard,
    }),
    [phase],
  )

  return (
    <KioskGreetingContext value={layer}>
      <div inert={isWallUp(phase)}>{children}</div>
      <GreetingWall
        phase={phase}
        greeting={greeting}
        greetingKey={flow.tap}
        field={badgeField}
        card={personCard}
        menu={menu}
        notice={flow.startedBy && startedNotice(flow.startedBy)}
        footer={
          greeting && (
            <GreetingActions
              countdownSeconds={greeting.countdownSeconds}
              onStart={() => void onStart()}
              onSecondary={onSecondary}
              onStop={stopCountdown}
              stopped={!countdownRunning}
              busy={busy || phase !== "greeting"}
            />
          )
        }
        onPhaseEnd={onPhaseEnd}
      />
    </KioskGreetingContext>
  )
}
