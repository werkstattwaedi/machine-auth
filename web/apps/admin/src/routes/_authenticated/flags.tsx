// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Feature-Flags (ADR-0058): what is switched on for everyone, and which
// people have their own value. A person's value is set on their profile.

import { useState } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import { where } from "firebase/firestore"
import {
  FEATURE_FLAGS,
  FEATURE_FLAG_IDS,
  featureFlagValuesOf,
  isFeatureEnabled,
  type FeatureFlag,
} from "@oww/shared"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { useDb, useFunctions } from "@modules/lib/firebase-context"
import { useCollection, useDocument } from "@modules/lib/firestore"
import { featureFlagsRef, usersCollection } from "@modules/lib/firestore-helpers"
import { rpcCallable } from "@modules/lib/rpc"
import { formatFullName } from "@modules/lib/username-utils"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { EmptyState } from "@modules/components/empty-state"
import { PageHeader } from "@modules/components/page-header"
import { PageLoading } from "@modules/components/page-loading"
import { Badge } from "@modules/components/ui/badge"
import { Card, CardContent } from "@modules/components/ui/card"
import { Label } from "@modules/components/ui/label"
import { Switch } from "@modules/components/ui/switch"
import { Flag } from "lucide-react"

export const Route = createFileRoute("/_authenticated/flags")({
  component: FlagsPage,
})

function FlagsPage() {
  const { data, loading, error } = useDocument(featureFlagsRef(useDb()))
  if (loading) return <PageLoading />
  return (
    <div className="space-y-4">
      <PageHeader title="Feature-Flags" backTo="/versions" backLabel="Zurück zu Versionen" />
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          Feature-Flags konnten nicht geladen werden: {error.message}
        </p>
      ) : FEATURE_FLAG_IDS.length === 0 ? (
        <EmptyState icon={Flag} title="Keine Feature-Flags" />
      ) : (
        FEATURE_FLAG_IDS.map((flag) => (
          <FlagCard key={flag} flag={flag} enabled={isFeatureEnabled(flag, data?.values, null)} />
        ))
      )}
    </div>
  )
}

function FlagCard({ flag, enabled }: { flag: FeatureFlag; enabled: boolean }) {
  const functions = useFunctions()
  const [confirming, setConfirming] = useState(false)
  const { mutate, loading } = useAsyncMutation({
    context: "admin.setFeatureFlag",
    successMessage: "Gespeichert",
  })
  const { data: people, error: peopleError } = useCollection(
    usersCollection(useDb()),
    where(`featureFlags.${flag}`, "in", [true, false]),
  )
  const { label, description, removeBy } = FEATURE_FLAGS[flag]
  const id = `flag-${flag}`

  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div title={description}>
            <h2 className="font-heading text-lg font-bold">{label}</h2>
            <p className="text-xs text-muted-foreground">
              <code>{flag}</code> · Entfernen bis {removeBy.split("-").reverse().join(".")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Label htmlFor={id}>Für alle</Label>
            <Switch
              id={id}
              checked={enabled}
              disabled={loading}
              onCheckedChange={() => setConfirming(true)}
            />
          </div>
        </div>
        {peopleError && (
          <p className="text-sm text-destructive" role="alert">
            Personen konnten nicht geladen werden: {peopleError.message}
          </p>
        )}
        {people.length > 0 && (
          <ul className="divide-y divide-border border-t border-border">
            {people.map((person) => (
              <li key={person.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <Link
                  to="/users/$userId"
                  params={{ userId: person.id }}
                  search={{ tab: "profile" }}
                  className="hover:underline"
                >
                  {formatFullName(person, "Person")}
                </Link>
                {featureFlagValuesOf(person.featureFlags)[flag] ? (
                  <Badge variant="success">ein</Badge>
                ) : (
                  <Badge variant="secondary">aus</Badge>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`«${label}» für alle ${enabled ? "ausschalten" : "einschalten"}?`}
        confirmLabel={enabled ? "Ausschalten" : "Einschalten"}
        onConfirm={() => {
          setConfirming(false)
          void mutate(async () => {
            await rpcCallable(
              functions,
              "authCall",
              "setFeatureFlag",
            )({ flag, enabled: !enabled })
          }).catch(() => undefined)
        }}
      />
    </Card>
  )
}
