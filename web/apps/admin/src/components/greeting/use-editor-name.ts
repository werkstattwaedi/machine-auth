// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { resolveRef, useLookup } from "@modules/lib/lookup"

/** Who saved a doc last, for the notice about a conflict. */
export function useEditorName(uid: string | null | undefined): string {
  const { users } = useLookup()
  return uid ? resolveRef(users, uid) : "Jemand"
}
