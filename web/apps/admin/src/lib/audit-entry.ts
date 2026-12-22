// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { AuditLogDoc } from "@modules/lib/firestore-entities"
import { contentKey } from "./content-key"

/** Fields whose content differs; who saved and when is no change. */
export function changedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) =>
      key !== "modifiedBy" &&
      key !== "modifiedAt" &&
      contentKey(before[key]) !== contentKey(after[key]),
  )
}

/**
 * The name of a greeting or picture, whose ids say nothing. Only for those:
 * elsewhere a name is personal data the log so far leaves to its detail page.
 */
export function entryName({
  collection,
  before,
  after,
}: Pick<AuditLogDoc, "collection" | "before" | "after">): string | null {
  if (collection !== "greeting_rules" && collection !== "greeting_illustrations") return null
  const name = after?.name ?? before?.name
  return typeof name === "string" && name ? name : null
}
