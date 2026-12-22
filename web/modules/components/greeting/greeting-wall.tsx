// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * «Schnell wachsen» (#872): the movement between the start screen and the
 * greeting. An overlay over the whole window whose wall lies exactly on the
 * start screen's badge field, turns teal while the tap is verified, grows into
 * the greeting and shrinks back.
 *
 * Purely driven by `phase`. The usual ways through it:
 *
 *   idle → loading → greeting → bare                  visit started
 *                        new page: bare → leaving → idle
 *                    greeting → visit → idle          «Zu meinem Besuch»
 *                    greeting → switching → greeting  second badge (KIO-6)
 *          loading → card → idle                      a visit is running
 *          loading → idle                             unknown badge (KIO-13)
 *
 * The page stays mounted underneath, up to `visit` and `card` with the start
 * screen: `field` is measured there when the wall leaves it and when it
 * returns. It should be `inert` as long as the wall is up, so that Tab doesn't
 * reach it. In `visit` the page rides up over the wall: give what is below its
 * header bar `WALL_RIDER_CLASS`.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ReactNode, RefObject } from "react"
import { Loader2 } from "lucide-react"
import type { KioskGreeting } from "@oww/shared"
import { cn } from "@modules/lib/utils"
import { GreetingContent, GreetingHeader, tintStyle } from "./greeting-stage"
import "./greeting-wall.css"

export type GreetingWallPhase =
  | "idle"
  | "loading"
  | "greeting"
  | "switching"
  | "bare"
  | "visit"
  | "card"
  | "leaving"

/** For the page's own content, in the phase `visit`. */
export const WALL_RIDER_CLASS = "gst-ride-up"

/** Milliseconds; the movements themselves are in greeting-wall.css. */
export const GREETING_WALL_TIMING = {
  /** The picture starts moving once most of the wall is there. */
  artDelay: 130,
  /** Everything has arrived: the countdown may start. */
  greeting: 420,
  /** Only the wall is left: the page may be replaced. */
  bare: 200,
  /** The wall is back in the badge field and gone. */
  leaving: 510,
  /** The page covers the wall. */
  visit: 320,
  /** The wall lies on the person's card and is gone. */
  card: 450,
  /** How long a pressed start button stays before `leaving`. */
  startedHold: 250,
} as const

/** `idle` after `visit`, in greeting-wall.css. */
const STRIP_FADE_MS = 220

export interface GreetingWallProps {
  phase: GreetingWallPhase
  /** Taken over on entering `greeting`; may be null in every other phase. */
  greeting: KioskGreeting | null
  /** The wall's colour as long as there is no greeting. */
  tint?: string
  /** One per tap: a new one replaces the content (and restarts the picture)
   * even when the same person gets the same greeting. */
  greetingKey: string
  /** The badge field on the start screen. */
  field?: RefObject<HTMLElement | null>
  /** The person's box on the Besuch step, where `card` ends. */
  card?: RefObject<HTMLElement | null>
  menu?: ReactNode
  footer?: ReactNode
  notice?: ReactNode
  /** Called once a phase with a movement has come to rest. */
  onPhaseEnd?: (phase: MovingPhase) => void
}

export type MovingPhase = "greeting" | "bare" | "leaving" | "visit" | "card"

function isMoving(phase: GreetingWallPhase): phase is MovingPhase {
  return phase in GREETING_WALL_TIMING
}

export function GreetingWall({
  phase,
  greeting,
  tint,
  greetingKey,
  field,
  card,
  menu,
  footer,
  notice,
  onPhaseEnd,
}: GreetingWallProps) {
  const root = useRef<HTMLDivElement>(null)

  // The content that is on the wall stays until the next greeting begins, so
  // it can fade out even if the caller has already dropped it.
  const [shown, setShown] = useState<{
    key: string
    greeting: KioskGreeting
  } | null>(null)
  if (
    phase === "greeting" &&
    greeting &&
    (shown?.greeting !== greeting || shown.key !== greetingKey)
  ) {
    setShown({ key: greetingKey, greeting })
  }

  // Where the wall goes from in `idle`: it is uncovered differently after each.
  const [trail, setTrail] = useState<{
    phase: GreetingWallPhase
    via: GreetingWallPhase | undefined
  }>({ phase, via: undefined })
  if (trail.phase !== phase) setTrail({ phase, via: trail.phase })

  useLayoutEffect(() => {
    const target =
      phase === "loading" || phase === "leaving"
        ? field
        : phase === "card"
          ? card
          : undefined
    if (!target) return
    const place = () => {
      if (root.current && target.current) placeOn(root.current, target.current)
    }
    place()
    window.addEventListener("resize", place)
    return () => window.removeEventListener("resize", place)
  }, [phase, field, card])

  const onPhaseEndRef = useRef(onPhaseEnd)
  useEffect(() => {
    onPhaseEndRef.current = onPhaseEnd
  })
  useEffect(() => {
    if (!isMoving(phase)) return
    // A timer rather than transitionend, which never comes when the window is
    // hidden or a transition is cut short.
    const timer = setTimeout(
      () => onPhaseEndRef.current?.(phase),
      GREETING_WALL_TIMING[phase],
    )
    return () => clearTimeout(timer)
  }, [phase, greetingKey])

  const wallIsUp = isWallUp(phase)
  // The page's own header lies under a strip of wall that is still fading.
  const [headerStays, setHeaderStays] = useState(false)
  if (phase === "visit" && !headerStays) setHeaderStays(true)
  const headerFades = headerStays && phase !== "visit"
  useEffect(() => {
    if (!headerFades) return
    const timer = setTimeout(() => setHeaderStays(false), STRIP_FADE_MS)
    return () => clearTimeout(timer)
  }, [headerFades])
  const verifying = phase === "loading" || phase === "switching"

  return (
    <div
      ref={root}
      className="gst gst-overlay"
      data-testid="greeting-wall"
      data-phase={phase}
      data-via={trail.via}
      style={tintStyle(shown?.greeting ?? (tint ? { tint } : null))}
    >
      <div className="gst-bench" />
      <div className="gst-wall" />
      {wallIsUp && shown && (
        <GreetingContent
          key={shown.key}
          greeting={shown.greeting}
          footer={footer}
          notice={notice}
          artDelayMs={GREETING_WALL_TIMING.artDelay}
          inert={phase !== "greeting"}
        />
      )}
      <Loader className="gst-loader" />
      <Loader className="gst-loader gst-loader-next" />
      <div role="status" className="sr-only">
        {verifying && "Badge erkannt. Deine Daten werden geladen."}
      </div>
      {(wallIsUp || headerStays) && <GreetingHeader menu={menu} />}
    </div>
  )
}

/** The wall covers the page: nothing underneath can be used. */
export function isWallUp(phase: GreetingWallPhase): boolean {
  return phase !== "idle" && phase !== "loading" && phase !== "card"
}

/** Hands the field's place to the stylesheet, relative to the overlay. */
function placeOn(root: HTMLElement, field: HTMLElement) {
  const outer = root.getBoundingClientRect()
  const rect = field.getBoundingClientRect()
  root.style.setProperty("--field-left", `${rect.left - outer.left}px`)
  root.style.setProperty("--field-top", `${rect.top - outer.top}px`)
  root.style.setProperty("--field-width", `${rect.width}px`)
  root.style.setProperty("--field-height", `${rect.height}px`)
  root.style.setProperty(
    "--field-radius",
    getComputedStyle(field).borderTopLeftRadius || "0px",
  )
}

/** Same words and look as the badge field's own progress state. Always
 * mounted, so that it can fade; the live region above does the talking. */
function Loader({ className }: { className: string }) {
  return (
    <div className={cn(className, "text-white")} aria-hidden="true">
      <span className="gst-loader-disc">
        <Loader2 className="animate-spin" />
      </span>
      <div>
        <div className="gst-loader-title">Badge erkannt</div>
        <div className="gst-loader-line">Deine Daten werden geladen …</div>
      </div>
    </div>
  )
}
