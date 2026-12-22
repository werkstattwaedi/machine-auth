// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A page loaded without a network ends on the browser's error page, and at the
 * kiosk nobody can leave that. So before it reloads, the kiosk waits until the
 * server can be reached again (#872).
 */

import { settlesWithin } from "./settles-within"

/** No answer for this long proves nothing: the reload is tried then. */
export const REACH_TIMEOUT_MS = 3_000
export const REACH_RETRY_MS = 3_000

let waiting = false
const listeners = new Set<() => void>()
function setWaiting(now: boolean) {
  if (waiting === now) return
  waiting = now
  listeners.forEach((listener) => listener())
}
export const isWaitingForServer = () => waiting
export function subscribeWaitingForServer(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

async function serverIsGone(): Promise<boolean> {
  if (navigator.onLine === false) return true
  let gone = false
  // Any answer will do, an error too.
  const asked = fetch("/version.json", { cache: "no-store" }).catch(() => {
    gone = true
  })
  await settlesWithin(asked, REACH_TIMEOUT_MS)
  return gone
}

function retryPause(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      window.removeEventListener("online", done)
      resolve()
    }
    const timer = setTimeout(done, REACH_RETRY_MS)
    window.addEventListener("online", done)
  })
}

/** Returns once the server answers, or `stillWanted` says no. */
export async function untilServerReachable({
  stillWanted = () => true,
  onWait,
}: {
  stillWanted?: () => boolean
  /** The network is gone; called once. */
  onWait?: () => void
} = {}): Promise<void> {
  if (!(await serverIsGone()) || !stillWanted()) return
  setWaiting(true)
  onWait?.()
  do await retryPause()
  while (stillWanted() && (await serverIsGone()))
}

export function forgetWaitingForTest(): void {
  setWaiting(false)
}
