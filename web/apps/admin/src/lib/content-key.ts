// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Content as one string; key order is not content (Firestore sorts keys). */
export function contentKey(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  )
}
