// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

/** The steps the indicator can lead to; Bezahlen opens by a method only. */
export type StepPath = "/checkin" | "/visit" | "/checkout"

type GoForward = (to: "/visit" | "/checkout") => void

interface StepNavValue {
  canContinue: boolean
  goForward: GoForward
  register: (canContinue: boolean) => void
  setGoForward: (go: GoForward) => void
}

const StepNavContext = createContext<StepNavValue | null>(null)

/**
 * Connects the step indicator (in the wizard chrome) with the step below it:
 * going forward has to do exactly what the step's own button does — check the
 * entries, save the persons — which only the step itself knows (CHK-59).
 */
export function StepNavProvider({ children }: { children: ReactNode }) {
  const [canContinue, register] = useState(false)
  const goRef = useRef<GoForward | null>(null)
  const value = useMemo<StepNavValue>(
    () => ({
      canContinue,
      goForward: (to) => goRef.current?.(to),
      register,
      setGoForward: (go) => {
        goRef.current = go
      },
    }),
    [canContinue],
  )
  return <StepNavContext.Provider value={value}>{children}</StepNavContext.Provider>
}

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
