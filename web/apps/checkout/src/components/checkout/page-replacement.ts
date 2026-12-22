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
 *
 * Whoever begins must end in a new page, whatever hangs on the way: every step
 * has its limit, and a watchdog stands behind all of them.
 */

import { untilServerReachable } from "@modules/lib/server-reachable"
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
/** A badge taking the page over. */
export interface BadgeTakeover {
  /** Whose visit was started for it. */
  startedHint: string | null
}
let newestSwitch: BadgeTakeover | null = null
const takeoverListeners = new Set<() => void>()
let tapCheck: Promise<unknown> | null = null

/** How long a step of the wipe may take. */
export const WIPE_STEP_TIMEOUT_MS = 5_000

/** A step of the wipe. Failed or hung, the reload comes all the same: it ends
 * a badge's session by itself. */
export async function wipeStep(
  name: string,
  step: () => Promise<void>,
): Promise<void> {
  const done = step().catch((err: unknown) => {
    console.error(`Page replacement: ${name} failed`, err)
  })
  if (!(await settlesWithin(done, WIPE_STEP_TIMEOUT_MS))) {
    console.error(`Page replacement: ${name} hangs`)
  }
}

/** More than all the steps may take together. */
export const REPLACEMENT_LIMIT_MS = 25_000
let watchdog: ReturnType<typeof setTimeout> | undefined

function replaceAtTheLatest(target: string): void {
  clearTimeout(watchdog)
  const mine = setTimeout(async () => {
    console.error("Page replacement hangs")
    const stillWanted = () => watchdog === mine
    await untilServerReachable({ stillWanted, handsOver: true })
    if (stillWanted()) window.location.replace(target)
  }, REPLACEMENT_LIMIT_MS)
  watchdog = mine
}

/** The new page is being loaded: from here on it takes as long as it takes. */
export function pageIsReplaced(): void {
  clearTimeout(watchdog)
  watchdog = undefined
}

/** From here on the page is about to be reset. The first call counts. */
export function announceReset(
  hints: StartOverHints = {},
  target = "/checkin?kiosk",
): void {
  reset ??= { hints, tokenId: getKioskTokenUser()?.tokenId ?? null }
  if (!isBadgeTakingOver()) replaceAtTheLatest(target)
}

export function pendingReset(): PendingReset | null {
  return reset
}

/** A badge takes the page over, with its page at `target`. The answer tells, after the wipe, whether it
 * is still the newest one. */
export function claimForBadge(
  target: string,
  startedHint: string | null = null,
): () => boolean {
  replaceAtTheLatest(target)
  const mine = { startedHint }
  newestSwitch = mine
  takeoverListeners.forEach((listener) => listener())
  return () => newestSwitch === mine
}

export function isBadgeTakingOver(): boolean {
  return newestSwitch !== null
}

/** For useSyncExternalStore. */
export function badgeTakeover(): BadgeTakeover | null {
  return newestSwitch
}
export function subscribeBadgeTakeover(listener: () => void): () => void {
  takeoverListeners.add(listener)
  return () => takeoverListeners.delete(listener)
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
  pageIsReplaced()
}
