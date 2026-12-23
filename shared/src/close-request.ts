// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Wire shape of one roster entry sent with a close or a priced payment
 * attempt. Identity travels as a plain `userId` string — a DocumentReference
 * does not survive callable serialization.
 */
export interface ClosePersonInput {
  name: string
  email?: string
  userType: string
  billingAddress?: {
    company?: string
    street?: string
    zip?: string
    city?: string
  } | null
  /** users/{id} the person was pre-filled from (owner, family roster). */
  userId?: string | null
  /** The person's own usage type (issue #605); required on every line. */
  usageType?: string | null
  /** users/{owner}/savedPersons/{id} the line was added from (issue #605). */
  savedPersonId?: string | null
}
