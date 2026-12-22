// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"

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

/** Not scroll: on the greeting screen that is never the person's doing. */
export const STOPPING_EVENTS = ["pointerdown", "keydown"] as const

export interface AutoStartCountdown {
  /** True while the countdown runs (not yet fired or stopped). */
  running: boolean
  /** True once the countdown has pressed the button itself. */
  fired: boolean
  /** True while a screenshot run holds the countdown still. */
  frozen: boolean
}

/**
 * Countdown of the greeting screen's start button (KIO-36): calls `onFire`
 * after `delayMs + seconds`, unless a click, a key press or a dialog opening
 * anywhere stops it first (KIO-11), or `halted` turns true. Then it is over
 * for good and `onCancel` is called.
 *
 * `delayMs` is the time the screen takes to arrive; a click during it already
 * stops the countdown. `seconds` null = none.
 */
export function useAutoStartCountdown({
  seconds,
  delayMs = 0,
  halted = false,
  onFire,
  onCancel,
}: {
  seconds: number | null
  delayMs?: number
  halted?: boolean
  onFire: () => void
  onCancel?: () => void
}): AutoStartCountdown {
  const [ended, setEnded] = useState(false)
  const [fired, setFired] = useState(false)
  const onFireRef = useRef(onFire)
  const onCancelRef = useRef(onCancel)
  useEffect(() => {
    onFireRef.current = onFire
    onCancelRef.current = onCancel
  })

  useEffect(() => {
    if (seconds === null || ended) return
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
    if (halted || document.querySelector(DIALOG_SELECTOR)) {
      finish(false)
      return
    }
    const observer = new MutationObserver(() => {
      if (document.querySelector(DIALOG_SELECTOR)) finish(false)
    })
    observer.observe(document.body, { childList: true, subtree: true })

    const touched = () => finish(false)
    for (const evt of STOPPING_EVENTS) {
      window.addEventListener(evt, touched, { capture: true, passive: true })
    }
    const timer = isFrozen()
      ? undefined
      : setTimeout(() => finish(true), delayMs + seconds * 1000)

    return () => {
      done = true
      observer.disconnect()
      for (const evt of STOPPING_EVENTS) {
        window.removeEventListener(evt, touched, { capture: true })
      }
      clearTimeout(timer)
    }
  }, [seconds, delayMs, halted, ended])

  return { running: seconds !== null && !ended, fired, frozen: isFrozen() }
}
