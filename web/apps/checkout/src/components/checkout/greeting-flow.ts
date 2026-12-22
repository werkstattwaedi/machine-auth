// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Where a badge tap leads at the kiosk (KIO-34, CHK-60), as the phases of the
 * greeting's wall. Pure, so all of it is testable without the wizard.
 */

import type { KioskGreeting } from "@oww/shared"
import type { GreetingWallPhase } from "@modules/components/greeting/greeting-wall"

export interface GreetingFlow {
  phase: GreetingWallPhase
  /** The tap `greeting` belongs to. */
  tap: string
  greeting: KioskGreeting | null
  countdownRunning: boolean
  /** A start was tried here: the checkout that opens is this visit. */
  startTried: boolean
  /** `loading` only: the check of the badge has begun on this page. */
  verifying: boolean
  /** A click or key press while the badge was verified: somebody is at it, so
   * the greeting comes without its countdown (KIO-11). */
  touched: boolean
}

export interface GreetingFlowInput {
  /** At the kiosk, on the check-in route. */
  enabled: boolean
  tap: string
  verifying: boolean
  /** A person is signed in with a badge. */
  identified: boolean
  /** That was this very tap. A tap may fail while an older session lives on. */
  verified: boolean
  checkoutLoading: boolean
  /** Where the open checkout is picked up; null without one. */
  openCheckout: "/checkin" | "/checkout" | null
  /** Null too when the welcome onboarding has to run first. */
  greeting: KioskGreeting | null
  /** Another badge takes this page over; its own comes in a moment. */
  takenOver: boolean
}

const IDLE: GreetingFlow = {
  phase: "idle",
  tap: "",
  greeting: null,
  countdownRunning: false,
  startTried: false,
  verifying: false,
  touched: false,
}

/** `handedOver`: this page replaces one on which its badge was tapped, and goes
 * on as that one looked. */
export function initialFlow(handedOver: boolean): GreetingFlow {
  return handedOver ? { ...IDLE, phase: "loading" } : IDLE
}

/** The flow after `input` arrived; the same object when nothing changes. */
export function advanceFlow(
  flow: GreetingFlow,
  input: GreetingFlowInput,
): GreetingFlow {
  const to = (phase: GreetingWallPhase) => ({ ...flow, phase })
  if (!input.enabled) return flow.phase === "idle" ? flow : IDLE
  if (
    input.takenOver &&
    (flow.phase === "loading" ||
      flow.phase === "greeting" ||
      flow.phase === "leaving")
  ) {
    return to("switching")
  }

  switch (flow.phase) {
    case "idle":
    case "card":
      return input.verifying
        ? { ...IDLE, phase: "loading", verifying: true }
        : flow

    case "loading": {
      if (input.verifying) {
        return flow.verifying ? flow : { ...flow, verifying: true }
      }
      if (!flow.verifying) return flow
      // An unknown badge or a failed check: back to the start screen.
      if (!input.identified || !input.verified) return to("idle")
      if (input.checkoutLoading) return flow
      // An open checkout always wins over the greeting.
      if (input.openCheckout) {
        return to(input.openCheckout === "/checkin" ? "card" : "idle")
      }
      if (!input.greeting) return to("idle")
      return {
        phase: "greeting",
        tap: input.tap,
        greeting: input.greeting,
        countdownRunning:
          input.greeting.countdownSeconds !== null && !flow.touched,
        startTried: false,
        verifying: false,
        touched: false,
      }
    }

    case "greeting":
      // The session ended, or another tap is in the address.
      if (!input.identified || input.tap !== flow.tap) return IDLE
      // Opened meanwhile by something else: a badge just bought, a machine.
      if (input.openCheckout && !flow.startTried) return to("visit")
      return flow

    // `leaving` and `switching` end with the page.
    default:
      return flow
  }
}

/** The page underneath looks like the start screen as long as a wall may
 * come from it or go back to it. */
export function showsStartScreen(phase: GreetingWallPhase): boolean {
  return phase !== "idle" && phase !== "card" && phase !== "visit"
}
