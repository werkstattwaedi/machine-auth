// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Person · Profil: the feature flags of this one account (ADR-0058). «Wie
 * alle» follows the value on the page Feature-Flags. Written through
 * authCall: the rules pin the field for every client.
 */

import {
  FEATURE_FLAGS,
  FEATURE_FLAG_IDS,
  featureFlagValuesOf,
  isFeatureEnabled,
  type FeatureFlag,
} from "@oww/shared"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { useDb, useFunctions } from "@modules/lib/firebase-context"
import { useDocument } from "@modules/lib/firestore"
import { featureFlagsRef } from "@modules/lib/firestore-helpers"
import type { UserDoc } from "@modules/lib/firestore-entities"
import { rpcCallable } from "@modules/lib/rpc"
import { Card, CardContent } from "@modules/components/ui/card"
import { Label } from "@modules/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@modules/components/ui/select"

const VALUES = { everyone: null, on: true, off: false } as const
type Choice = keyof typeof VALUES

export function FeatureFlagsCard({ userId, user }: { userId: string; user: UserDoc }) {
  const functions = useFunctions()
  const { data: everyone } = useDocument(featureFlagsRef(useDb()))
  const { mutate, loading } = useAsyncMutation({
    context: "admin.setUserFeatureFlag",
    successMessage: "Gespeichert",
  })
  if (FEATURE_FLAG_IDS.length === 0) return null

  const own = featureFlagValuesOf(user.featureFlags)
  const choose = (flag: FeatureFlag, choice: Choice) =>
    mutate(async () => {
      await rpcCallable(
        functions,
        "authCall",
        "setUserFeatureFlag",
      )({ userId, flag, enabled: VALUES[choice] })
    }).catch(() => undefined)

  return (
    <Card className="mt-4 max-w-xl">
      <CardContent className="space-y-4 pt-6">
        <h3 className="font-heading text-lg font-bold">Feature-Flags</h3>
        {FEATURE_FLAG_IDS.map((flag) => {
          const { label, description } = FEATURE_FLAGS[flag]
          const value = own[flag]
          const id = `feature-flag-${flag}`
          return (
            <div key={flag} className="flex items-center justify-between gap-4">
              <Label htmlFor={id} title={description}>
                {label}
              </Label>
              <Select
                value={value === undefined ? "everyone" : value ? "on" : "off"}
                onValueChange={(choice) => void choose(flag, choice as Choice)}
                disabled={loading}
              >
                <SelectTrigger id={id} className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="everyone">
                    Wie alle ({isFeatureEnabled(flag, everyone?.values, null) ? "ein" : "aus"})
                  </SelectItem>
                  <SelectItem value="on">Ein</SelectItem>
                  <SelectItem value="off">Aus</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}
