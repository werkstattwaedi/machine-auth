// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  forgetWaitingForTest,
  isWaitingForServer,
  REACH_RETRY_MS,
  REACH_RETRY_TIMEOUT_MS,
  REACH_TIMEOUT_MS,
  untilServerReachable,
} from "./server-reachable"

const ask = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("fetch", ask)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  ask.mockReset()
  forgetWaitingForTest()
})

it("goes on at once when the server answers, whatever it says", async () => {
  ask.mockResolvedValue(new Response(null, { status: 500 }))
  await untilServerReachable()
  expect(isWaitingForServer()).toBe(false)
})

it("waits while the network is gone", async () => {
  ask.mockRejectedValue(new TypeError("Failed to fetch"))
  const done = vi.fn()
  const onWait = vi.fn()
  void untilServerReachable({ onWait }).then(done)
  await vi.advanceTimersByTimeAsync(5 * REACH_RETRY_MS)
  expect(isWaitingForServer()).toBe(true)
  expect(onWait).toHaveBeenCalledOnce()
  expect(done).not.toHaveBeenCalled()
  ask.mockResolvedValue(new Response())
  await vi.advanceTimersByTimeAsync(REACH_RETRY_MS)
  expect(done).toHaveBeenCalledOnce()
})

it("takes silence for no answer, then for as long as it lasts", async () => {
  ask.mockReturnValue(new Promise(() => {}))
  const done = vi.fn()
  void untilServerReachable().then(done)
  await vi.advanceTimersByTimeAsync(REACH_TIMEOUT_MS)
  expect(isWaitingForServer()).toBe(true)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(done).not.toHaveBeenCalled()
  // Slow, but an answer.
  ask.mockImplementation(
    () =>
      new Promise((resolve) =>
        setTimeout(() => resolve(new Response()), REACH_RETRY_TIMEOUT_MS - 1),
      ),
  )
  await vi.advanceTimersByTimeAsync(3 * REACH_RETRY_TIMEOUT_MS)
  expect(done).toHaveBeenCalledOnce()
})

it("asks even when the browser believes to be offline", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
  ask.mockResolvedValue(new Response())
  await untilServerReachable()
  expect(isWaitingForServer()).toBe(false)
})

it.each([true, false])("given up, the page stays covered only for a successor: %s", async (handsOver) => {
  ask.mockRejectedValue(new TypeError("Failed to fetch"))
  let wanted = true
  const done = vi.fn()
  void untilServerReachable({ stillWanted: () => wanted, handsOver }).then(done)
  await vi.advanceTimersByTimeAsync(0)
  expect(isWaitingForServer()).toBe(true)
  wanted = false
  await vi.advanceTimersByTimeAsync(REACH_RETRY_MS)
  expect(done).toHaveBeenCalledOnce()
  expect(isWaitingForServer()).toBe(handsOver)
})
