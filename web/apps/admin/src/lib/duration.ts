// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { UsageMachineDoc } from "@modules/lib/firestore-entities"
import { billedSecondsOf } from "@modules/lib/machine-usage"

/**
 * Human-compact duration: "1h 20m", "45m". Returns "–" for a missing value
 * (usage still running).
 */
export function formatDuration(seconds: number | null): string {
  if (seconds == null || seconds < 0) return "–"
  const totalMinutes = Math.round(seconds / 60)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  return `${hours}h ${String(minutes).padStart(2, "0")}m`
}

/**
 * A machine session's billed time (MAC-10), not its wall-clock length: on a
 * sensed machine only the in-use time is billed, and showing the session
 * length made the visit's machine row look wrong (#873).
 */
export function formatBilledDuration(
  usage: Pick<UsageMachineDoc, "billableSeconds" | "startTime" | "endTime">,
): string {
  return formatDuration(billedSecondsOf(usage))
}
