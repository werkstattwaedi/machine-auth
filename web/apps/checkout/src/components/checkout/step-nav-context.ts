// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createContext, useContext, useEffect } from "react"

/** The steps the indicator can lead to; Bezahlen opens by a method only. */
export type StepPath = "/checkin" | "/visit" | "/checkout"

export type GoForward = (to: "/visit" | "/checkout") => void

export interface StepNavValue {
  canContinue: boolean
  goForward: GoForward
  register: (canContinue: boolean) => void
  setGoForward: (go: GoForward) => void
}

export const StepNavContext = createContext<StepNavValue | null>(null)

/** For the indicator: whether, and how, the current step continues. */
export function useStepNav(): Pick<StepNavValue, "canContinue" | "goForward"> {
  const ctx = useContext(StepNavContext)
  if (!ctx) throw new Error("useStepNav must be used inside StepNavProvider")
  return ctx
}

/**
 * For a step: publish its continue action while mounted. `canContinue` is
 * the enabled state of the step's own button. A no-op without a provider, so
 * a step renders on its own in tests.
 */
export function useStepForward(canContinue: boolean, go: GoForward): void {
  const ctx = useContext(StepNavContext)
  const register = ctx?.register
  const setGoForward = ctx?.setGoForward
  // On every render: the action closes over the entries as they are now.
  useEffect(() => {
    setGoForward?.(go)
  })
  useEffect(() => {
    register?.(canContinue)
    return () => register?.(false)
  }, [register, canContinue])
}
