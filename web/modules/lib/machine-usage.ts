// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { UsageMachineDoc } from "./firestore-entities"

type BilledTimeFields = Pick<
  UsageMachineDoc,
  "billableSeconds" | "startTime" | "endTime"
>

/**
 * The time a machine session was billed for (MAC-10), in seconds — the
 * number every screen shows as a session's duration, so the sessions add up
 * to the machine row of the visit (CHK-44, #873). On a sensed machine that
 * is the in-use time, frozen in `billableSeconds` at upload; legacy records
 * without it were billed on their wall-clock length, which the accumulation
 * in `handle_upload_usage.ts` falls back to the same way. Null while the
 * session is still running.
 */
export function billedSecondsOf(usage: BilledTimeFields): number | null {
  if (typeof usage.billableSeconds === "number") return usage.billableSeconds
  if (!usage.startTime || !usage.endTime) return null
  const seconds = (usage.endTime.toMillis() - usage.startTime.toMillis()) / 1000
  return seconds < 0 ? null : seconds
}
