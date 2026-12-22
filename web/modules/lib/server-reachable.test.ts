// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  forgetWaitingForTest,
  isWaitingForServer,
  REACH_RETRY_MS,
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

it("takes silence for no proof", async () => {
  ask.mockReturnValue(new Promise(() => {}))
  const done = vi.fn()
  void untilServerReachable().then(done)
  await vi.advanceTimersByTimeAsync(REACH_TIMEOUT_MS)
  expect(done).toHaveBeenCalledOnce()
})

it("gives up when something newer took over", async () => {
  ask.mockRejectedValue(new TypeError("Failed to fetch"))
  let wanted = true
  const done = vi.fn()
  void untilServerReachable({ stillWanted: () => wanted }).then(done)
  await vi.advanceTimersByTimeAsync(0)
  wanted = false
  await vi.advanceTimersByTimeAsync(REACH_RETRY_MS)
  expect(done).toHaveBeenCalledOnce()
})
