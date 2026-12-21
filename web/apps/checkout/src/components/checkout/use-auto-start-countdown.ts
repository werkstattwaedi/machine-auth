// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"
import { ACTIVITY_EVENTS } from "./kiosk-idle-dialog"

/**
 * Screenshot hook: with `window.__OWW_FREEZE_AUTO_START__ = true` (set by a
 * Playwright init script) the countdown renders a fixed partial fill and never
 * fires, so a baseline of the running countdown is deterministic.
 */
function isFrozen(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as unknown as { __OWW_FREEZE_AUTO_START__?: boolean })
      .__OWW_FREEZE_AUTO_START__ === true
  )
}

/** How full the button is while held still for a screenshot. */
export const FROZEN_PERCENT = 40

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]'

export interface AutoStartCountdown {
  /** True while the countdown runs (not yet fired, cancelled or touched). */
  running: boolean
  /** Fill width in percent the button should transition to. */
  fillPercent: number
  /** Transition duration for the fill, in ms (0 = no transition). */
  fillDurationMs: number
  /** True once the countdown has pressed the button itself. */
  fired: boolean
  /** True while a screenshot run holds the countdown still. */
  frozen: boolean
}

/**
 * Kiosk "Besuch starten" countdown (issue #732): runs `durationMs` from mount
 * and then calls `onFire`, unless the person touches the screen first —
 * pointerdown, keydown or scroll anywhere (the idle watcher's activity
 * events), or a dialog opening over the page (badge purchase, switch
 * confirmation). Either ends it for good and calls `onCancel`; the button
 * then stays a plain primary.
 *
 * `seconds` is the greeting screen's form (#872): stops on a click, a key or a
 * dialog only — a scroll there is never the person's doing —, and may start
 * after `delayMs`, while the screen is still moving in. A touch during the
 * delay already ends it.
 *
 * `durationMs` undefined = no countdown. Turning it undefined while running
 * stops the timer silently (the caller already knows why).
 *
 * The fill uses the same single CSS width transition as AutoActionButton:
 * JS only schedules the one completion timeout.
 */
export function useAutoStartCountdown({
  durationMs: durationMsProp,
  seconds,
  delayMs = 0,
  onFire,
  onCancel,
}: {
  durationMs?: number
  seconds?: number | null
  delayMs?: number
  onFire: () => void
  onCancel?: () => void
}): AutoStartCountdown {
  const ignoreScroll = seconds != null
  const durationMs = seconds != null ? seconds * 1000 : durationMsProp
  const [ended, setEnded] = useState(false)
  const [fired, setFired] = useState(false)
  const [armed, setArmed] = useState(false)
  const onFireRef = useRef(onFire)
  const onCancelRef = useRef(onCancel)
  useEffect(() => {
    onFireRef.current = onFire
    onCancelRef.current = onCancel
  })
  const frozen = isFrozen()
  const active = durationMs !== undefined && !ended

  useEffect(() => {
    if (durationMs === undefined || ended) return
    let done = false
    const finish = (fire: boolean) => {
      if (done) return
      done = true
      setEnded(true)
      setFired(fire)
      if (fire) onFireRef.current()
      else onCancelRef.current?.()
    }

    // A dialog already up (or opening later) means the person is busy with
    // something else — never start a visit underneath it.
    if (document.querySelector(DIALOG_SELECTOR)) {
      finish(false)
      return
    }
    const observer = new MutationObserver(() => {
      if (document.querySelector(DIALOG_SELECTOR)) finish(false)
    })
    observer.observe(document.body, { childList: true, subtree: true })

    const touched = () => finish(false)
    const events = ignoreScroll
      ? ACTIVITY_EVENTS.filter((evt) => evt !== "scroll")
      : ACTIVITY_EVENTS
    for (const evt of events) {
      // Capture: scroll inside an inner container doesn't bubble.
      window.addEventListener(evt, touched, { capture: true, passive: true })
    }

    // Double rAF: the 0% state must paint before the target flips to 100%,
    // or the transition is skipped (see AutoActionButton).
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setArmed(true))
    })
    const timer = isFrozen()
      ? null
      : setTimeout(() => finish(true), delayMs + durationMs)

    return () => {
      done = true
      observer.disconnect()
      for (const evt of events) {
        window.removeEventListener(evt, touched, { capture: true })
      }
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      if (timer) clearTimeout(timer)
    }
  }, [durationMs, delayMs, ignoreScroll, ended])

  if (!active) {
    return { running: false, fillPercent: 0, fillDurationMs: 0, fired, frozen }
  }
  if (frozen) {
    return {
      running: true,
      fillPercent: FROZEN_PERCENT,
      fillDurationMs: 0,
      fired,
      frozen,
    }
  }
  return {
    fired,
    frozen,
    running: true,
    fillPercent: armed ? 100 : 0,
    fillDurationMs: durationMs,
  }
}
