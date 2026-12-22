// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useMemo, useRef, useState, type ReactNode } from "react"
import {
  StepNavContext,
  type GoForward,
  type StepNavValue,
} from "./step-nav-context"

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
