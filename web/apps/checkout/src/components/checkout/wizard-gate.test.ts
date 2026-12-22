// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, it, expect } from "vitest"
import {
  openCheckoutLanding,
  reachableSteps,
  showNoCheckoutGate,
  wizardStep,
  type StepNavState,
  type WizardGateState,
} from "./wizard-gate"

function state(overrides: Partial<WizardGateState>): WizardGateState {
  return {
    pathname: "/checkout",
    hasOpenCheckout: true,
    pendingCheckout: false,
    paymentChosen: false,
    committed: false,
    submitting: false,
    ...overrides,
  }
}

describe("wizardStep", () => {
  it("Check Out is step 3 until a card is chosen, then step 4 in place (#750)", () => {
    expect(wizardStep(state({}))).toBe(2)
    expect(wizardStep(state({ paymentChosen: true }))).toBe(3)
    expect(wizardStep(state({ committed: true }))).toBe(3)
    expect(wizardStep(state({ pathname: "/visit" }))).toBe(1)
    expect(wizardStep(state({ pathname: "/account/bills" }))).toBe(null)
  })
})

describe("showNoCheckoutGate", () => {
  it("gates /visit and /checkout without an open checkout", () => {
    expect(showNoCheckoutGate(state({ hasOpenCheckout: false }))).toBe(true)
    expect(showNoCheckoutGate(state({ pathname: "/visit", hasOpenCheckout: false }))).toBe(true)
  })

  it("does not gate while the commit closes the checkout, nor after it answered", () => {
    // The closed checkout leaves the open-checkout query, possibly before
    // the close answers — the page must not flash the gate in between.
    expect(showNoCheckoutGate(state({ hasOpenCheckout: false, submitting: true }))).toBe(false)
    expect(showNoCheckoutGate(state({ hasOpenCheckout: false, committed: true }))).toBe(false)
  })

  it("does not gate a checkout whose create is still on its way", () => {
    expect(
      showNoCheckoutGate(state({ pathname: "/visit", hasOpenCheckout: false, pendingCheckout: true })),
    ).toBe(false)
  })

  it("a commit elsewhere never keeps /visit open", () => {
    expect(
      showNoCheckoutGate(state({ pathname: "/visit", hasOpenCheckout: false, committed: true })),
    ).toBe(true)
  })
})

describe("openCheckoutLanding (CHK-60)", () => {
  // 10:00 in Zurich, summer time.
  const now = new Date("2026-07-15T08:00:00Z")
  const opened = (iso: string) => ({ created: { toDate: () => new Date(iso) } })

  it.each([
    ["this morning", "2026-07-15T06:30:00Z", "/checkin"],
    ["right after today's 03:00 rollover", "2026-07-15T01:00:00Z", "/checkin"],
    ["before it: still yesterday's visit", "2026-07-15T00:59:00Z", "/checkout"],
    ["last week", "2026-07-08T08:00:00Z", "/checkout"],
  ])("opened %s", (_name, iso, to) => {
    expect(openCheckoutLanding(opened(iso), now)).toBe(to)
  })

  it("a checkout whose create time isn't known yet was just opened", () => {
    expect(openCheckoutLanding({ created: null }, now)).toBe("/checkin")
  })
})

describe("reachableSteps (CHK-59)", () => {
  const nav = (o: Partial<StepNavState>): StepNavState => ({
    currentStep: 0,
    canContinue: true,
    completed: false,
    busy: false,
    ...o,
  })

  it.each([
    ["Besuch, can continue", { currentStep: 0 }, [1, 2]],
    ["Besuch, continue disabled", { currentStep: 0, canContinue: false }, []],
    ["Material", { currentStep: 1 }, [0, 2]],
    ["Material, an entry invalid", { currentStep: 1, canContinue: false }, [0]],
    ["Check Out", { currentStep: 2, canContinue: false }, [0, 1]],
    ["Bezahlen before the commit", { currentStep: 3, canContinue: false }, [0, 1, 2]],
    ["commit or terminal payment under way", { currentStep: 3, busy: true }, []],
    ["after the commit", { currentStep: 3, completed: true }, []],
    ["outside the steps", { currentStep: null }, []],
  ])("%s", (_name, state, steps) => {
    const reachable = reachableSteps(nav(state))
    expect(reachable.flatMap((ok, i) => (ok ? [i] : []))).toEqual(steps)
  })

  it("Bezahlen is never reachable", () => {
    for (const currentStep of [0, 1, 2, 3]) {
      expect(reachableSteps(nav({ currentStep }))[3]).toBe(false)
    }
  })
})
