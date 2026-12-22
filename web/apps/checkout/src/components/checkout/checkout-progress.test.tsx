// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The step indicator's buttons and how a step publishes its way forward. */

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { CheckoutProgress } from "./checkout-progress"
import { StepNavProvider } from "./step-nav"
import { useStepForward, useStepNav } from "./step-nav-context"

afterEach(cleanup)

describe("CheckoutProgress", () => {
  it("only reachable steps can be pressed; the current one is marked", () => {
    const onSelect = vi.fn()
    render(
      <CheckoutProgress
        currentStep={1}
        reachable={[true, false, true, false]}
        onSelect={onSelect}
      />,
    )
    const steps = screen.getAllByRole("button")
    expect(steps.map((s) => (s as HTMLButtonElement).disabled)).toEqual([
      false, true, false, true,
    ])
    expect(steps.map((s) => s.getAttribute("aria-current"))).toEqual([
      null, "step", null, null,
    ])
    steps.forEach((s) => fireEvent.click(s))
    expect(onSelect.mock.calls).toEqual([[0], [2]])
  })
})

describe("step navigation", () => {
  function Indicator() {
    const { canContinue, goForward } = useStepNav()
    return (
      <button disabled={!canContinue} onClick={() => goForward("/checkout")}>
        vor
      </button>
    )
  }
  function Step({ ok, go }: { ok: boolean; go: (to: string) => void }) {
    useStepForward(ok, go)
    return null
  }

  it("runs the mounted step's latest action, and none once it is gone", () => {
    const first = vi.fn()
    const latest = vi.fn()
    const page = (step: React.ReactNode) => (
      <StepNavProvider>
        <Indicator />
        {step}
      </StepNavProvider>
    )
    const { rerender } = render(page(<Step ok go={first} />))
    rerender(page(<Step ok go={latest} />))
    const button = screen.getByRole<HTMLButtonElement>("button")
    fireEvent.click(button)
    expect(latest).toHaveBeenCalledExactlyOnceWith("/checkout")
    expect(first).not.toHaveBeenCalled()

    rerender(page(<Step ok={false} go={latest} />))
    expect(button.disabled).toBe(true)
    rerender(page(<Step ok go={latest} />))
    rerender(page(null))
    expect(button.disabled).toBe(true)
  })
})
