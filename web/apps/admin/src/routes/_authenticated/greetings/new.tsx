// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { GREETING_LIMITS } from "@oww/shared"
import { useGreetingContent } from "@/components/greeting/use-greeting-content"
import { GreetingEditor } from "@/components/greeting/greeting-editor"
import { newRuleDraft, ruleToDraft } from "@/lib/greeting-draft"

export const Route = createFileRoute("/_authenticated/greetings/new")({
  validateSearch: (search: Record<string, unknown>): { copy?: string } =>
    typeof search.copy === "string" ? { copy: search.copy } : {},
  component: function NewRulePage() {
    const { copy } = Route.useSearch()
    return <NewRule key={copy ?? ""} copy={copy} />
  },
})

/** The everyday picture of the seed. */
const DEFAULT_PICTURE = "default"
const COPY_SUFFIX = " (Kopie)"

function NewRule({ copy }: { copy: string | undefined }) {
  const { rules, illustrations } = useGreetingContent()
  const [{ initial, isCopy }] = useState(() => {
    const original = rules.find((rule) => rule.id === copy)
    const draft = original && ruleToDraft(original)
    if (draft) {
      const name = draft.name.slice(0, GREETING_LIMITS.name - COPY_SUFFIX.length)
      return { initial: { ...draft, name: name + COPY_SUFFIX }, isCopy: true }
    }
    return {
      initial: {
        ...newRuleDraft(),
        illustration: illustrations.has(DEFAULT_PICTURE) ? DEFAULT_PICTURE : null,
      },
      isCopy: false,
    }
  })
  return <GreetingEditor initial={initial} isCopy={isCopy} />
}
