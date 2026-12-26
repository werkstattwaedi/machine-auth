// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useCallback } from "react"
import { isFeatureEnabled, type FeatureFlag, type FeatureFlagValues } from "@oww/shared"
import { useDb } from "../lib/firebase-context"
import { useDocument } from "../lib/firestore"
import { featureFlagsRef } from "../lib/firestore-helpers"

/**
 * Whether a feature flag is on (ADR-0058), live. `person` is the account's
 * own `featureFlags`: from the users doc, or from the kiosk session's payload
 * (a badge session can't read the doc); nothing for a guest. Off until
 * `config/flags` is loaded, and when it can't be read.
 *
 * This only decides what to show. What must not happen while a flag is off
 * is refused by the server (`hasFeature` in the functions).
 */
export function useFeatureFlags(
  person: FeatureFlagValues | null | undefined,
): (flag: FeatureFlag) => boolean {
  const db = useDb()
  const { data } = useDocument(featureFlagsRef(db))
  const everyone = data?.values
  return useCallback((flag) => isFeatureEnabled(flag, everyone, person), [everyone, person])
}
