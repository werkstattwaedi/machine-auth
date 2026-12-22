// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A page loaded without a network ends on the browser's error page, and at the
 * kiosk nobody can leave that. So before it reloads, the kiosk waits until the
 * server can be reached again (#872).
 */

import { settlesWithin } from "./settles-within"

/** How long the first answer may take before the person is told. */
export const REACH_TIMEOUT_MS = 3_000
/** Later ones get more time: a slow network is one, too. */
export const REACH_RETRY_TIMEOUT_MS = 10_000
export const REACH_RETRY_MS = 3_000

const GIVEN_UP_CHECK_MS = 200

const waiters = new Set<symbol>()
const listeners = new Set<() => void>()
const changed = () => listeners.forEach((listener) => listener())
export const isWaitingForServer = () => waiters.size > 0
export function subscribeWaitingForServer(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Any answer will do, an error too. Silence won't: a line that swallows
 * requests would swallow the page as well. */
async function serverAnswers(withinMs: number): Promise<boolean> {
  const request = new AbortController()
  let answered = false
  const asked = fetch("/version.json", {
    cache: "no-store",
    signal: request.signal,
  }).then(() => {
    answered = true
  })
  await settlesWithin(asked, withinMs)
  if (!answered) request.abort()
  return answered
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

/**
 * Returns once the server answers, or `stillWanted` says no. The page then
 * stays covered until it is replaced; given up, only when somebody else is
 * about to replace it (`handsOver`).
 */
export async function untilServerReachable({
  stillWanted = () => true,
  handsOver = false,
  onWait,
}: {
  stillWanted?: () => boolean
  handsOver?: boolean
  /** The server doesn't answer; called once. */
  onWait?: () => void
} = {}): Promise<void> {
  if ((await serverAnswers(REACH_TIMEOUT_MS)) || !stillWanted()) return
  const me = Symbol()
  waiters.add(me)
  changed()
  // Uncovered at once, not only after the try that is running.
  const watch = setInterval(() => {
    if (stillWanted()) return
    clearInterval(watch)
    if (handsOver) return
    waiters.delete(me)
    changed()
  }, GIVEN_UP_CHECK_MS)
  onWait?.()
  do await retryPause()
  while (stillWanted() && !(await serverAnswers(REACH_RETRY_TIMEOUT_MS)))
  if (stillWanted()) clearInterval(watch)
}

export function forgetWaitingForTest(): void {
  waiters.clear()
  changed()
}
