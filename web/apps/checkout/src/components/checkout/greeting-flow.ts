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
  /** Whose visit this tap started (KIO-16), to be told on the wall. */
  startedBy: string | null
  /**
   * `switching` only: the new badge is being verified on this page. Until
   * then the wall is waiting, for the reload or for the check to begin.
   */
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
  startedBy: string | null
}

const IDLE: GreetingFlow = {
  phase: "idle",
  tap: "",
  greeting: null,
  countdownRunning: false,
  startTried: false,
  startedBy: null,
  verifying: false,
  touched: false,
}

/** A page loaded in place of one with its wall up starts with it: for the
 * next badge, or to take the wall back into the start screen's field. */
export function initialFlow(wallFor: "badge" | "start" | null): GreetingFlow {
  if (wallFor === null) return IDLE
  return { ...IDLE, phase: wallFor === "badge" ? "switching" : "bare" }
}

/** The flow after `input` arrived; the same object when nothing changes. */
export function advanceFlow(
  flow: GreetingFlow,
  input: GreetingFlowInput,
): GreetingFlow {
  const to = (phase: GreetingWallPhase) => ({ ...flow, phase })
  if (!input.enabled) return flow.phase === "idle" ? flow : IDLE

  switch (flow.phase) {
    case "idle":
    case "card":
      return input.verifying ? { ...IDLE, phase: "loading" } : flow

    case "loading":
    case "switching": {
      if (input.verifying) {
        return flow.verifying ? flow : { ...flow, verifying: true }
      }
      if (flow.phase === "switching" && !flow.verifying) return flow
      if (!input.identified || !input.verified) {
        // An unknown badge or a failed check: back to the start screen.
        return to(flow.phase === "switching" ? "leaving" : "idle")
      }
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
        startedBy: input.startedBy,
        verifying: false,
        touched: false,
      }
    }

    // The wall of the visit before is still going back into the field.
    case "bare":
    case "leaving":
      return input.verifying
        ? { ...IDLE, phase: "switching", verifying: true }
        : flow

    case "greeting":
      // The session ended, or another tap is in the address.
      if (!input.identified || input.tap !== flow.tap) return IDLE
      // Opened meanwhile by something else: a badge just bought, a machine.
      if (input.openCheckout && !flow.startTried) return to("visit")
      return flow

    default:
      return flow
  }
}

/** The page underneath looks like the start screen as long as a wall may
 * come from it or go back to it. */
export function showsStartScreen(phase: GreetingWallPhase): boolean {
  return phase !== "idle" && phase !== "card" && phase !== "visit"
}
