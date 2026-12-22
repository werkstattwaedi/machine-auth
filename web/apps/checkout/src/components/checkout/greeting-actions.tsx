// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { KioskGreeting } from "@oww/shared"
import { Button } from "@modules/components/ui/button"
import {
  greetingButtonClass,
  greetingButtonLabels,
  StartLabel,
  ToVisitLabel,
} from "@modules/components/greeting/greeting-buttons"
import { GREETING_WALL_TIMING } from "@modules/components/greeting/greeting-wall"
import { AutoActionButton } from "./auto-action-button"

export interface GreetingActionsProps {
  /** From the greeting; null = first badge, nothing starts by itself. */
  countdownSeconds: KioskGreeting["countdownSeconds"]
  /** Countdown run out, or the button pressed. */
  onStart: () => void
  /** «Abbrechen», or on a first badge «Nur ausprobiert». */
  onCancel: () => void
  onToVisit: () => void
  /** The person (or a dialog) stopped the countdown. */
  onStop?: () => void
  /** The countdown is over without having pressed the button. */
  stopped?: boolean
  /** A start is under way: no button can be pressed. */
  busy?: boolean
}

/**
 * The buttons of the kiosk's greeting screen (#872), for the footer of
 * `GreetingWall`. Mount one per greeting — a stopped countdown stays stopped.
 */
export function GreetingActions({
  countdownSeconds,
  onStart,
  onCancel,
  onToVisit,
  onStop,
  stopped = false,
  busy = false,
}: GreetingActionsProps) {
  const { cancel, toVisit } = greetingButtonLabels(countdownSeconds)
  return (
    <>
      <Button
        variant="outline"
        className={greetingButtonClass("cancel")}
        onClick={onCancel}
        disabled={busy}
      >
        {cancel}
      </Button>
      {toVisit && (
        <Button
          variant="outline"
          className={greetingButtonClass("toVisit")}
          onClick={onToVisit}
          disabled={busy}
        >
          <ToVisitLabel />
        </Button>
      )}
      <AutoActionButton
        seconds={countdownSeconds}
        delayMs={GREETING_WALL_TIMING.greeting}
        onAction={onStart}
        onStop={onStop}
        stopped={stopped}
        disabled={busy}
        className={greetingButtonClass("start")}
      >
        <StartLabel countdownSeconds={countdownSeconds} />
      </AutoActionButton>
    </>
  )
}
