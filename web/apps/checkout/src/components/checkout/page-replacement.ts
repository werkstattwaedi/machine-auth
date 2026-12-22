// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Who replaces the kiosk's page, page-wide (#872).
 *
 * Two things do so, each after a wipe that takes a moment: a reset
 * (`runStartOver`) and a badge taking over (`confirmTagSwitch`). A badge
 * tapped while a reset is under way must win — a reset that came last would
 * throw the tap away, and the person would stand in front of an empty start
 * screen. Neither side can reach the other's state (the badge router lives
 * outside the wizard), so it is kept here. A new page starts afresh.
 */

import { settlesWithin } from "@modules/lib/settles-within"
import { getKioskTokenUser } from "@modules/lib/token-auth"
import type { StartOverHints } from "./start-over"

/** How long a reset waits for the answer about a badge just tapped. */
export const TAP_CHECK_TIMEOUT_MS = 3_000

interface PendingReset {
  /** What the start screen was going to say. */
  hints: StartOverHints
  /** The badge whose session ends: the wipe forgets it before the reload. */
  tokenId: string | null
}

let reset: PendingReset | null = null
let newestSwitch: symbol | null = null
let tapCheck: Promise<unknown> | null = null

/** From here on the page is about to be reset. The first call counts. */
export function announceReset(hints: StartOverHints = {}): void {
  reset ??= { hints, tokenId: getKioskTokenUser()?.tokenId ?? null }
}

export function pendingReset(): PendingReset | null {
  return reset
}

/** A badge takes the page over. The answer tells, after the wipe, whether it
 * is still the newest one. */
export function claimForBadge(): () => boolean {
  const mine = Symbol()
  newestSwitch = mine
  return () => newestSwitch === mine
}

export function isBadgeTakingOver(): boolean {
  return newestSwitch !== null
}

/** A tapped badge is being looked up; a reset waits for the outcome. */
export function holdResetFor(check: Promise<unknown>): void {
  tapCheck = Promise.allSettled([tapCheck, check])
}

/** Until no tapped badge is being looked up any more, also none tapped during
 * the wait; at most TAP_CHECK_TIMEOUT_MS in all. */
export async function tapsChecked(): Promise<void> {
  const allChecked = async () => {
    let seen: typeof tapCheck = null
    while (tapCheck !== seen) {
      seen = tapCheck
      await seen
    }
  }
  await settlesWithin(allChecked(), TAP_CHECK_TIMEOUT_MS)
}

export function forgetPageReplacementForTest(): void {
  reset = null
  newestSwitch = null
  tapCheck = null
}
