// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Which wizard step the layout shows, which steps its indicator leads to,
 * where an open checkout is picked up again, and whether the page must be
 * gated for want of one. Pure, so all of it is testable without the router.
 */

import { isCheckoutStale } from "@modules/lib/session-day"

export interface WizardGateState {
  pathname: string
  hasOpenCheckout: boolean
  /** A checkout create is in flight (/checkin's "Weiter"). */
  pendingCheckout: boolean
  /** A card was chosen on Check Out (step 4 in place). */
  paymentChosen: boolean
  /**
   * The commit answered (the page shows the confirmation), or a terminal
   * payment is under way — its checkout closes on Wallee's confirmation.
   */
  committed: boolean
  /** The commit (the close) is in flight. */
  submitting: boolean
}

/** The progress indicator's step (0..3), or null outside the steps. */
export function wizardStep(s: WizardGateState): number | null {
  if (s.pathname.startsWith("/checkin")) return 0
  if (s.pathname.startsWith("/visit")) return 1
  if (s.pathname.startsWith("/checkout")) {
    return s.paymentChosen || s.committed ? 3 : 2
  }
  return null
}

/**
 * True when /visit or /checkout has no checkout to act on. Two hand-offs
 * are not that: a fresh checkout whose create is still on its way, and the
 * commit on /checkout — it closes the checkout, which drops out of the
 * open-checkout query possibly before the close answers, and from then on
 * the page shows the confirmation.
 */
export function showNoCheckoutGate(s: WizardGateState): boolean {
  const gateable =
    s.pathname.startsWith("/visit") || s.pathname.startsWith("/checkout")
  const committing =
    s.pathname.startsWith("/checkout") && (s.committed || s.submitting)
  return gateable && !s.hasOpenCheckout && !s.pendingCheckout && !committing
}

/**
 * Where a person with an open checkout lands on opening the app, or at the
 * kiosk after a badge tap or code sign-in (CHK-60): today's visit is picked
 * up at Besuch, where it can still be cancelled; one from an earlier business
 * day only waits to be paid.
 */
export function openCheckoutLanding(
  checkout: { created?: unknown },
  now: Date = new Date(),
): "/checkin" | "/checkout" {
  const created = (
    checkout.created as { toDate(): Date } | null | undefined
  )?.toDate()
  return created && isCheckoutStale(created, now) ? "/checkout" : "/checkin"
}

export interface StepNavState {
  /** `wizardStep`'s answer. */
  currentStep: number | null
  /**
   * The step's own way forward is open: its continue button is enabled.
   * False too while no step has reported one.
   */
  canContinue: boolean
  /** The checkout is committed, or the terminal approved its payment. */
  completed: boolean
  /** A commit is in flight, or a card was read at the terminal (KIO-22). */
  busy: boolean
}

/** Which of the four steps the indicator leads to right now (CHK-59). */
export function reachableSteps(s: StepNavState): boolean[] {
  return [0, 1, 2, 3].map((step) => {
    if (s.currentStep === null || s.completed || s.busy) return false
    // Only a payment method opens Bezahlen (CHK-19).
    if (step === s.currentStep || step === 3) return false
    return step < s.currentStep || s.canContinue
  })
}
