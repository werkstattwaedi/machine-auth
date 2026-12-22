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
  type MovingPhase,
} from "@modules/components/greeting/greeting-wall"
import { wallParam, wallTint } from "@modules/components/greeting/wall-address"
import { settlesWithin } from "@modules/lib/settles-within"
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

/** From «Zu meinem Besuch» until the page takes clicks. */
const CLICK_GUARD_MS = 600

const START_SCREEN_FONTS_MS = 1_000
const startScreenFonts = async () => {
  await Promise.all(
    ["700 16px Bitter", '400 16px "Roboto Slab"'].map((font) =>
      document.fonts?.load(font),
    ),
  )
}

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
  // The wall this page was loaded with.
  const [tint] = useState(() => wallTint(search.wall))
  const badgeField = useRef<HTMLDivElement>(null)
  const personCard = useRef<HTMLDivElement>(null)

  const [stored, setFlow] = useState<GreetingFlow>(() =>
    initialFlow(
      search.wall === undefined ? null : search.picc && search.cmac ? "badge" : "start",
    ),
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
    onGreeting:
      phase === "greeting" || phase === "switching" || phase === "bare",
    wall: wallParam(greeting?.tint ?? tint),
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
      () => goFrom("greeting", isBadgeTakingOver() ? "switching" : "bare"),
      Math.max(0, GREETING_WALL_TIMING.startedHold - held),
    )
  }
  const onSecondary = () => {
    if (greeting?.countdownSeconds === null) {
      resetWith({ triedHint: firstName })
      goFrom("greeting", "bare")
    } else {
      goFrom("greeting", "visit")
    }
  }

  // The new page's own fonts, or the start screen would come up in others
  // and change under the wall leaving it.
  useEffect(() => {
    if (phase !== "bare" || hints) return
    let current = true
    void settlesWithin(startScreenFonts(), START_SCREEN_FONTS_MS).then(() => {
      if (current) goFrom("bare", "leaving")
    })
    return () => {
      current = false
    }
  }, [phase, hints])

  const onPhaseEnd = (ended: MovingPhase) => {
    if (ended === "greeting") return
    if (ended === "bare") {
      // Reset under the bare wall: the fresh page starts with the same one
      // and takes it back into its badge field.
      if (hints) void ctx.startOver({ ...hints, wall: wallParam(greeting?.tint) })
      return
    }
    goFrom(ended, "idle")
  }

  // Both parameters are for this one tap: gone from the address once used.
  const told = flow.startedBy !== null && search.started !== undefined
  const wallUsed = search.wall !== undefined && phase !== "switching" && phase !== "bare"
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

  // The page's footer comes up right under the button just pressed: the second
  // click of a double click must not land on it.
  const [clickGuard, setClickGuard] = useState(false)
  if (phase === "visit" && !clickGuard) setClickGuard(true)
  const guardOver = clickGuard && phase !== "visit"
  useEffect(() => {
    if (!guardOver) return
    const timer = setTimeout(
      () => setClickGuard(false),
      CLICK_GUARD_MS - GREETING_WALL_TIMING.visit,
    )
    return () => clearTimeout(timer)
  }, [guardOver])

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
      <div inert={isWallUp(phase) || clickGuard}>{children}</div>
      <GreetingWall
        phase={phase}
        tint={tint}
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
              busy={busy || ctx.openCheckoutLoading || phase !== "greeting"}
            />
          )
        }
        onPhaseEnd={onPhaseEnd}
      />
    </KioskGreetingContext>
  )
}
