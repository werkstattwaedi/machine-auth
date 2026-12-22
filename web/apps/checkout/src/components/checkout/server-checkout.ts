// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A checkout the server has just created or added to: its id comes back with
 * the call, a moment before the open-checkout query shows it (#872). Whoever
 * goes on in between must use that checkout instead of opening a second one.
 * Kept outside React: the badge dialog also lives above the wizard, and the
 * membership is bought in the member area.
 */

import { useEffect, useSyncExternalStore } from "react"

/** How long the check-in waits for the query. After that it goes on, still
 * writing to the checkout it knows of. */
export const SERVER_CHECKOUT_WAIT_MS = 5_000

interface ServerCheckout {
  id: string
  /** The Firebase principal it was made for. */
  uid: string | null
  waiting: boolean
}

let current: ServerCheckout | null = null
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function set(next: ServerCheckout | null) {
  current = next
  for (const listener of listeners) listener()
}

/** Call it before anything on screen lets the person go on. */
export function expectServerCheckout(id: string, uid: string | null): void {
  clearTimeout(timer)
  set({ id, uid, waiting: true })
  timer = setTimeout(() => {
    if (current?.id === id) set({ ...current, waiting: false })
  }, SERVER_CHECKOUT_WAIT_MS)
}

/** Only if it is this one, when given. */
export function forgetServerCheckout(id?: string): void {
  if (!current || (id && current.id !== id)) return
  clearTimeout(timer)
  set(null)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The checkout of `uid` that `openIds`, the query's answer, doesn't show
 * yet. */
export function useServerCheckout(
  openIds: string[],
  uid: string | null,
): { id: string | null; waiting: boolean } {
  const expected = useSyncExternalStore(subscribe, () => current)
  const arrived = !!expected && openIds.includes(expected.id)
  useEffect(() => {
    if (arrived) forgetServerCheckout()
  }, [arrived])
  if (!expected || arrived || expected.uid !== uid) {
    return { id: null, waiting: false }
  }
  return { id: expected.id, waiting: expected.waiting }
}
