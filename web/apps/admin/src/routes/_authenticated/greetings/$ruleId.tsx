// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { createFileRoute, useNavigate } from "@tanstack/react-router"
import { Loader2, Trash2 } from "lucide-react"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { EmptyState } from "@modules/components/empty-state"
import { Button } from "@modules/components/ui/button"
import { ActionButton } from "@/components/admin/hint"
import { PageHeader } from "@/components/admin/page-header"
import { useGreetingContent, type StoredRule } from "@/components/greeting/use-greeting-content"
import { GreetingEditor } from "@/components/greeting/greeting-editor"
import { useGreetingCall } from "@/components/greeting/use-greeting-call"
import { ruleToDraft, unknownRuleReason } from "@/lib/greeting-draft"

export const Route = createFileRoute("/_authenticated/greetings/$ruleId")({
  component: function RulePage() {
    const { ruleId } = Route.useParams()
    // Keyed: the editor's state belongs to one rule.
    return <Rule key={ruleId} id={ruleId} />
  },
})

function Rule({ id }: { id: string }) {
  const { rules } = useGreetingContent()
  const stored = rules.find((rule) => rule.id === id)
  // What the editing began with: the rule may be deleted elsewhere meanwhile,
  // and that must not take the unsaved texts along.
  const [opened] = useState(stored)
  const [initial] = useState(() => (stored ? ruleToDraft(stored) : null))

  if (!opened) {
    return (
      <div>
        <PageHeader title="Gruss" backTo="/greetings" backLabel="Zurück zu den Grüssen" />
        <EmptyState title="Diesen Gruss gibt es nicht" />
      </div>
    )
  }
  if (!initial) return <UnreadableRule rule={opened} />
  return <GreetingEditor id={id} initial={initial} stored={stored} />
}

/** A doc the form has no fields for (ADM-24): it can only be deleted. */
function UnreadableRule({ rule }: { rule: StoredRule }) {
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState(false)
  const remove = useGreetingCall<{ id: string }>("deleteGreetingRule", {
    errorMessage: "Gruss konnte nicht gelöscht werden",
    successMessage: "Gruss gelöscht",
  })
  const name = rule.name || rule.id
  return (
    <div>
      <PageHeader
        title={name}
        backTo="/greetings"
        backLabel="Zurück zu den Grüssen"
        action={
          <div className="flex gap-2.5">
            <Button
              variant="outline"
              disabled={remove.loading}
              onClick={() => setConfirming(true)}
            >
              {remove.loading ? <Loader2 className="animate-spin" /> : <Trash2 />}
              Löschen
            </Button>
            <ActionButton unavailable="Dieser Gruss lässt sich hier nicht bearbeiten">
              Speichern
            </ActionButton>
          </div>
        }
      />
      <div
        role="alert"
        className="rounded-md bg-destructive/10 px-4 py-3 text-sm text-destructive"
      >
        {unknownRuleReason(rule)}
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`«${name}» löschen?`}
        confirmLabel="Löschen"
        destructive
        onConfirm={() =>
          void remove
            .call({ id: rule.id })
            .then(() => navigate({ to: "/greetings" }))
            .catch(() => {})
        }
      />
    </div>
  )
}
