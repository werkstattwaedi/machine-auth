// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createContext, useContext, type RefObject } from "react"
import type { GreetingWallPhase } from "@modules/components/greeting/greeting-wall"

/** What the page under the greeting's wall needs to know (#872). */
export interface KioskGreetingLayer {
  phase: GreetingWallPhase
  /** Look like the start screen, whoever is signed in by now. */
  startScreen: boolean
  /** The start screen's badge field, where the wall comes from. */
  badgeField?: RefObject<HTMLDivElement | null>
  /** The person's box on the Besuch step. */
  personCard?: RefObject<HTMLDivElement | null>
}

export const NO_GREETING: KioskGreetingLayer = {
  phase: "idle",
  startScreen: false,
}

export const KioskGreetingContext =
  createContext<KioskGreetingLayer>(NO_GREETING)

export function useKioskGreeting(): KioskGreetingLayer {
  return useContext(KioskGreetingContext)
}
