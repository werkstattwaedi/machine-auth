// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { AlertDialogAction } from "@modules/components/ui/alert-dialog"
import { Button } from "@modules/components/ui/button"
import { cn } from "@modules/lib/utils"
import { FROZEN_PERCENT, useAutoStartCountdown } from "./use-auto-start-countdown"
import "./auto-action-button.css"

type AutoActionButtonProps = TimedButtonProps | InterruptibleButtonProps

/**
 * Two kinds of countdown share the look:
 *  - `durationMs`: runs out no matter what (dialogs, "Fertig").
 *  - `seconds`: a click, a key press or a dialog anywhere stops it for good,
 *    the button then waits, filled as far as it got (greeting screen, #872).
 */
export function AutoActionButton(props: AutoActionButtonProps) {
  return props.seconds === undefined ? (
    <TimedButton {...props} />
  ) : (
    <InterruptibleButton {...props} />
  )
}

interface InterruptibleButtonProps {
  /** Null = no countdown, an ordinary button. */
  seconds: number | null
  /** Head start for the screen to arrive before the button begins to fill. */
  delayMs?: number
  /**
   * Called when the countdown runs out (once) and on every click, so a failed
   * start can be tried again: set `disabled` while the action runs.
   */
  onAction: () => void
  /** The countdown was stopped by the person, or a dialog. */
  onStop?: () => void
  /** Stops the countdown from outside; it doesn't come back. */
  stopped?: boolean
  disabled?: boolean
  className?: string
  children: ReactNode
}

function InterruptibleButton({
  seconds,
  delayMs = 0,
  onAction,
  onStop,
  stopped = false,
  disabled = false,
  className,
  children,
}: InterruptibleButtonProps) {
  const [pressed, setPressed] = useState(false)
  const { running, fired, frozen } = useAutoStartCountdown({
    seconds,
    delayMs,
    // Whatever disabled it has taken over; it must not press itself as well.
    halted: stopped || disabled,
    onFire: onAction,
    onCancel: onStop,
  })
  const full = fired || pressed

  return (
    <Button
      onClick={() => {
        setPressed(true)
        onAction()
      }}
      disabled={disabled}
      className={cn("relative overflow-hidden", className)}
      data-countdown={running ? "running" : undefined}
    >
      {seconds !== null && (
        <span
          aria-hidden
          data-testid="auto-action-progress"
          className="auto-action-fill absolute inset-0 bg-[#24747c]"
          style={
            full
              ? { animation: "none" }
              : {
                  animationDuration: `${seconds}s`,
                  // Paused, it stays where it was; a negative delay is how
                  // far in a screenshot holds it.
                  animationPlayState: running && !frozen ? "running" : "paused",
                  animationDelay: frozen
                    ? `${(-seconds * FROZEN_PERCENT) / 100}s`
                    : `${delayMs}ms`,
                }
          }
        />
      )}
      <span className="relative z-10">{children}</span>
    </Button>
  )
}

interface TimedButtonProps {
  seconds?: undefined
  /** Time from mount until the action auto-fires. */
  durationMs: number
  /** Fired exactly once — by the timer or an explicit click, whichever
   * comes first. */
  onAction: () => void
  children: ReactNode
  /**
   * Render a plain button instead of an AlertDialog action — for a
   * countdown on the page itself (the checkout's "Fertig", #750).
   */
  standalone?: boolean
  /** A grey one, for an action that isn't the one wished for. */
  muted?: boolean
}

/**
 * Action button whose background fills while an auto-accept timer drains —
 * the MaCo terminal's "Beenden?" pattern. Shared by every kiosk auto-dismiss
 * flow (the checkout's "Fertig", the idle watcher) so they all look
 * and behave identically.
 *
 * The fill is a single CSS width transition over the full duration. The
 * previous per-tick JS repaint rounded the width to whole percent, which
 * stepped visibly (a 1% step every ~300ms on a 30s timer); the compositor
 * interpolates a lone transition smoothly. JS only schedules the one
 * completion timeout.
 */
function TimedButton({
  durationMs,
  onAction,
  children,
  standalone = false,
  muted = false,
}: TimedButtonProps) {
  // false until the first paint committed width 0 — flipping to true then
  // starts the one full-duration transition to 100%.
  const [armed, setArmed] = useState(false)
  const onActionRef = useRef(onAction)
  onActionRef.current = onAction
  const firedRef = useRef(false)
  const fire = () => {
    if (firedRef.current) return
    firedRef.current = true
    onActionRef.current()
  }

  useEffect(() => {
    // Double rAF: the browser must paint the 0% state before the target
    // flips to 100%, otherwise the transition is skipped entirely and the
    // bar jumps straight to full.
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setArmed(true))
    })
    const timer = setTimeout(fire, durationMs)
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [durationMs])

  const Action = standalone ? Button : AlertDialogAction
  return (
    <Action
      onClick={fire}
      variant={muted ? "outline" : undefined}
      className="relative overflow-hidden"
    >
      <span
        aria-hidden
        data-testid="auto-action-progress"
        className={cn(
          "absolute inset-y-0 left-0",
          muted ? "bg-[#ccc]" : "bg-[#24747c]",
        )}
        style={{
          width: armed ? "100%" : "0%",
          transitionProperty: "width",
          transitionTimingFunction: "linear",
          transitionDuration: `${durationMs}ms`,
        }}
      />
      <span className="relative z-10">{children}</span>
    </Action>
  )
}
