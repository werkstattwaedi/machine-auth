// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Feature flags (ADR-0058): switched for everyone in `config/flags`, or for
 * one account in `users/{uid}.featureFlags`, without a deploy.
 *
 * Every flag is off until someone switches it on, so code behind one must
 * work with the flag off. A flag lives until its feature is on for everyone:
 * then the flag and the old path are removed. `feature-flags.test.ts` fails
 * once `removeBy` has passed.
 *
 * `config/flags` is publicly readable: a flag's id must not give away
 * anything.
 */

export interface FeatureFlagInfo {
  /** Shown to admins (German UI). */
  label: string
  /** What being on changes, shown to admins as a tooltip. */
  description: string
  /** GitHub login of who removes it. */
  owner: string
  /** Day (YYYY-MM-DD) by which the flag is gone from the code. */
  removeBy: string
}

export const FEATURE_FLAGS = {
  walleeWeb: {
    label: "Online bezahlen",
    description:
      "Besuche und offene Rechnungen auf dem eigenen Gerät über Wallee bezahlen (ADR-0056).",
    owner: "michschn",
    removeBy: "2027-03-31",
  },
} as const satisfies Record<string, FeatureFlagInfo>

export type FeatureFlag = keyof typeof FEATURE_FLAGS
export const FEATURE_FLAG_IDS = Object.keys(FEATURE_FLAGS) as FeatureFlag[]

/** What is stored: only the flags someone switched. */
export type FeatureFlagValues = Partial<Record<FeatureFlag, boolean>>

export function isFeatureFlag(value: unknown): value is FeatureFlag {
  return (FEATURE_FLAG_IDS as readonly unknown[]).includes(value)
}

/** A stored map, without flags that are gone from the code. */
export function featureFlagValuesOf(stored: unknown): FeatureFlagValues {
  const values: FeatureFlagValues = {}
  if (typeof stored !== "object" || stored === null) return values
  for (const id of FEATURE_FLAG_IDS) {
    const value = (stored as Record<string, unknown>)[id]
    if (typeof value === "boolean") values[id] = value
  }
  return values
}

/**
 * The one answer to "is this on?", for the web apps and the functions.
 * `everyone` is `config/flags.values`, `person` the account's
 * `featureFlags` (nothing for a guest); the person's own value wins.
 */
export function isFeatureEnabled(
  flag: FeatureFlag,
  everyone: unknown,
  person: unknown,
): boolean {
  return (
    featureFlagValuesOf(person)[flag] ?? featureFlagValuesOf(everyone)[flag] ?? false
  )
}

/** Flags that differ between two environments' `config/flags.values`. */
export function differingFlags(a: unknown, b: unknown): FeatureFlag[] {
  return FEATURE_FLAG_IDS.filter(
    (id) => isFeatureEnabled(id, a, null) !== isFeatureEnabled(id, b, null),
  )
}
