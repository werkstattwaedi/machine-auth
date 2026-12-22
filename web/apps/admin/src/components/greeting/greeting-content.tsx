// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useMemo, useState, type ReactNode } from "react"
import { useDb } from "@modules/lib/firebase-context"
import { useCollection } from "@modules/lib/firestore"
import {
  greetingIllustrationsCollection,
  greetingRulesCollection,
} from "@modules/lib/firestore-helpers"
import { PageLoading } from "@modules/components/page-loading"
import { QueryError } from "@modules/components/query-error"
import { byName } from "@/lib/greeting-draft"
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
          .sort(byName)
          .map((picture) => [picture.id, picture]),
      ),
    }),
    [rules.data, pictures.data],
  )

  // Once loaded the pages stay, whatever becomes of the listeners: replacing
  // them would throw away what is being edited.
  const [loaded, setLoaded] = useState(false)
  const error = rules.error || pictures.error
  const loading = rules.loading || pictures.loading
  if (!loaded && !error && !loading) setLoaded(true)
  if (!loaded && error) return <QueryError context="Grüsse" />
  if (!loaded && loading) return <PageLoading />
  return (
    <GreetingContentContext value={content}>{children}</GreetingContentContext>
  )
}
