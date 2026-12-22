// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useMemo, type ReactNode } from "react"
import { useDb } from "@modules/lib/firebase-context"
import { useCollection } from "@modules/lib/firestore"
import {
  greetingIllustrationsCollection,
  greetingRulesCollection,
} from "@modules/lib/firestore-helpers"
import { PageLoading } from "@modules/components/page-loading"
import { QueryError } from "@modules/components/query-error"
import { GreetingContentContext } from "./use-greeting-content"

/**
 * Rules and pictures for all pages of «Grüsse»: every one of them needs both,
 * and loading them once per visit instead of once per tab saves the reads.
 */
export function GreetingContentProvider({ children }: { children: ReactNode }) {
  const db = useDb()
  const rules = useCollection(greetingRulesCollection(db))
  const pictures = useCollection(greetingIllustrationsCollection(db))
  const content = useMemo(
    () => ({
      rules: rules.data,
      illustrations: new Map(
        [...pictures.data]
          .sort((a, b) => a.name.localeCompare(b.name, "de-CH", { numeric: true }))
          .map((picture) => [picture.id, picture]),
      ),
    }),
    [rules.data, pictures.data],
  )

  if (rules.error || pictures.error) return <QueryError context="Grüsse" />
  if (rules.loading || pictures.loading) return <PageLoading />
  return (
    <GreetingContentContext value={content}>{children}</GreetingContentContext>
  )
}
