// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Functions } from "firebase/functions"

const call = vi.fn()
const reportRpcError = vi.fn()
vi.mock("@modules/lib/rpc", () => ({
  rpcCallable: () => call,
  reportRpcError: (...args: unknown[]) => reportRpcError(...args),
}))

import { checkPayment, PAYMENT_LOOK_MS, PAYMENT_WATCH_MS } from "./online-payment"

const functions = {} as Functions
const target = { checkoutId: "co1" }
const answer = (status: string) => ({ data: { status } })
const fail = (code: string) => Object.assign(new Error("x"), { code: `functions/${code}` })

beforeEach(() => {
  vi.useFakeTimers()
  call.mockReset()
  reportRpcError.mockReset()
})
afterEach(() => vi.useRealTimers())

describe("checkPayment", () => {
  it("asks again while the payment is undecided", async () => {
    call.mockResolvedValueOnce(answer("pending")).mockResolvedValueOnce(answer("paid"))
    const result = checkPayment(functions, target, "watch")
    await vi.advanceTimersByTimeAsync(PAYMENT_WATCH_MS)
    expect(await result).toEqual({ status: "paid" })
    expect(call).toHaveBeenCalledTimes(2)
  })

  it("gives up watching after a while", async () => {
    call.mockResolvedValue(answer("pending"))
    const result = checkPayment(functions, target, "watch")
    await vi.advanceTimersByTimeAsync(PAYMENT_WATCH_MS)
    expect(await result).toEqual({ status: "pending" })
    const asked = call.mock.calls.length
    await vi.advanceTimersByTimeAsync(PAYMENT_WATCH_MS)
    expect(call).toHaveBeenCalledTimes(asked)
  })

  it("survives a dropped connection, and says so when it stays down", async () => {
    call.mockRejectedValueOnce(fail("unavailable")).mockResolvedValueOnce(answer("failed"))
    const first = checkPayment(functions, target, "watch")
    await vi.advanceTimersByTimeAsync(PAYMENT_WATCH_MS)
    expect(await first).toEqual({ status: "failed" })

    call.mockRejectedValue(fail("unavailable"))
    const second = checkPayment(functions, target, "watch")
    await vi.advanceTimersByTimeAsync(PAYMENT_WATCH_MS)
    expect(await second).toEqual({ status: "unreachable" })
    expect(reportRpcError).toHaveBeenCalledOnce()
  })

  it("doesn't insist when it isn't this session's visit", async () => {
    call.mockRejectedValue(fail("permission-denied"))
    expect(await checkPayment(functions, target, "watch")).toEqual({ status: "denied" })
    expect(call).toHaveBeenCalledOnce()
  })

  it("a look asks once and never waits for long", async () => {
    call.mockResolvedValue(answer("pending"))
    expect(await checkPayment(functions, target, "look")).toEqual({ status: "pending" })
    expect(call).toHaveBeenCalledOnce()

    call.mockReturnValue(new Promise(() => {}))
    const hanging = checkPayment(functions, target, "look")
    await vi.advanceTimersByTimeAsync(PAYMENT_LOOK_MS)
    expect(await hanging).toEqual({ status: "unreachable" })
  })
})
