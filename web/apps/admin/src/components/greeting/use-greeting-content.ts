// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createContext, useContext } from "react"
import type {
  GreetingIllustrationDoc,
  GreetingRuleDoc,
} from "@modules/lib/firestore-entities"

export type StoredRule = GreetingRuleDoc & { id: string }
export type StoredIllustration = GreetingIllustrationDoc & { id: string }

interface GreetingContent {
  rules: StoredRule[]
  /** By id, in the order of their names. */
  illustrations: Map<string, StoredIllustration>
}

/** Filled by `GreetingContentProvider`. */
export const GreetingContentContext = createContext<GreetingContent | null>(null)

export function useGreetingContent(): GreetingContent {
  const content = useContext(GreetingContentContext)
  if (!content) throw new Error("useGreetingContent needs a GreetingContentProvider")
  return content
}
