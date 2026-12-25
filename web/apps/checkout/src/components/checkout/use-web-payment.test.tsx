// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A visit's online payment (ADR-0056): the way to Wallee's page, and what the
 * page makes of the server's answer on the return, on a later visit, and when
 * the browser's Back restores the page as it was left.
 */

import { StrictMode } from "react"
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const prepare = vi.fn()
const checkStatus = vi.fn()
vi.mock("@modules/lib/rpc", () => ({
  rpcCallable: (_f: unknown, _g: string, method: string) =>
    method === "prepareWebPayment" ? prepare : checkStatus,
  reportRpcError: vi.fn(),
}))
vi.mock("@modules/lib/firebase-context", () => {
  const functions = {}
  return { useFunctions: () => functions }
})
const toastError = vi.fn()
vi.mock("sonner", () => ({ toast: { error: (m: string) => toastError(m), success: vi.fn() } }))
vi.mock("firebase/functions", () => ({ httpsCallable: () => async () => ({}) }))

import { PAYMENT_WATCH_MS, paymentPage, REDIRECT_STUCK_MS } from "@/lib/online-payment"
import { useWebPayment } from "./use-web-payment"
import { readWebPaymentNote, writeWebPaymentNote } from "./web-payment-note"

type Args = Parameters<typeof useWebPayment>[0]
const openPage = vi.spyOn(paymentPage, "open").mockImplementation(() => {})

const visit = { id: "co1" }
const paidVisit = {
  id: "co1",
  webAttemptCount: 2,
  webAttempts: { "2": { amount: 25, createdAt: { toMillis: () => 0 } } },
} as unknown as NonNullable<Args["openCheckout"]>

function args(overrides: Partial<Args> = {}): Args {
  return {
    enabled: true,
    returned: false,
    uid: "u1",
    authLoading: false,
    openCheckout: visit,
    openCheckoutLoading: false,
    buildClosePayload: async () => ({ personsPayload: [], summary: { tip: 4 } as never }),
    saveEdits: vi.fn(async () => true),
    onTipRestored: vi.fn(),
    onPaid: vi.fn(),
    dropReturn: vi.fn(),
    ...overrides,
  }
}

function setup(overrides: Partial<Args> = {}) {
  const initialProps = args(overrides)
  const hook = renderHook((p: Args) => useWebPayment(p), { initialProps, wrapper: StrictMode })
  const change = (more: Partial<Args>) => hook.rerender({ ...initialProps, ...more })
  return { ...initialProps, hook, change, phase: () => hook.result.current.webPayment?.phase ?? null }
}

const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
const answers = (status: string, more: object = {}) =>
  checkStatus.mockResolvedValue({ data: { status, ...more } })
const redirect = { data: { status: "redirect", paymentUrl: "https://pay.example/1" } }

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  prepare.mockReset().mockResolvedValue(redirect)
  checkStatus.mockReset()
  openPage.mockClear()
  toastError.mockClear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("to Wallee's page", () => {
  it("prices the visit, remembers it, and leaves", async () => {
    const { hook, saveEdits, dropReturn, phase } = setup()
    await settle()
    act(() => void hook.result.current.start())
    expect(phase()).toBe("starting")
    await settle()

    expect(prepare).toHaveBeenCalledWith({ checkoutId: "co1", persons: [], summary: { tip: 4 } })
    expect(saveEdits).toHaveBeenCalled()
    expect(dropReturn).toHaveBeenCalled()
    expect(openPage).toHaveBeenCalledWith("https://pay.example/1")
    expect(readWebPaymentNote("u1")).toEqual({ uid: "u1", checkoutId: "co1", seen: false })
  })

  it("a double click starts one payment", async () => {
    const { hook } = setup()
    await settle()
    act(() => {
      void hook.result.current.start()
      void hook.result.current.start()
    })
    await settle()
    act(() => void hook.result.current.start())
    await settle()
    expect(prepare).toHaveBeenCalledOnce()
    expect(openPage).toHaveBeenCalledOnce()
  })

  it("a refusal is told and leaves the page usable", async () => {
    prepare.mockRejectedValue(
      Object.assign(new Error("Grund"), { code: "functions/failed-precondition" }),
    )
    const { hook, phase } = setup()
    await settle()
    act(() => void hook.result.current.start())
    await settle()
    expect(toastError).toHaveBeenCalledWith("Grund")
    expect(phase()).toBeNull()
    expect(openPage).not.toHaveBeenCalled()
  })

  it("an earlier attempt that was paid: shown instead of paying again", async () => {
    prepare.mockResolvedValue({ data: { status: "paid" } })
    answers("paid", { amount: 25, payerEmail: "max@example.com" })
    const { hook, onPaid } = setup()
    await settle()
    act(() => void hook.result.current.start())
    await settle()
    expect(openPage).not.toHaveBeenCalled()
    expect(hook.result.current.webPayment).toMatchObject({
      phase: "paid",
      amount: 25,
      payerEmail: "max@example.com",
    })
    expect(onPaid).toHaveBeenCalled()
  })

  it("the visit closed meanwhile: paid if the server says so, else refused", async () => {
    const closed = Object.assign(new Error("x"), {
      code: "functions/failed-precondition",
      details: { reason: "checkout-closed" },
    })
    prepare.mockRejectedValue(closed)
    answers("paid")
    const { hook, phase } = setup()
    await settle()
    act(() => void hook.result.current.start())
    await settle()
    expect(phase()).toBe("paid")
    expect(toastError).not.toHaveBeenCalled()
  })

  it("still here after a while: the button works again", async () => {
    const { hook, phase } = setup()
    await settle()
    act(() => void hook.result.current.start())
    await settle()
    expect(phase()).toBe("starting")
    await settle(REDIRECT_STUCK_MS)
    expect(phase()).toBeNull()
  })

  it("restored by the browser's Back: usable at once, and shows a payment that went through", async () => {
    const { hook, phase } = setup()
    await settle()
    act(() => void hook.result.current.start())
    await settle()
    answers("pending")
    const back = () => {
      const event = Object.assign(new Event("pageshow"), { persisted: true })
      act(() => void window.dispatchEvent(event))
    }
    back()
    expect(phase()).toBeNull()
    await settle()
    expect(phase()).toBeNull()

    act(() => void hook.result.current.start())
    await settle()
    answers("paid")
    back()
    await settle()
    expect(phase()).toBe("paid")
  })
})

describe("back from Wallee's page", () => {
  beforeEach(() => writeWebPaymentNote({ uid: "u1", checkoutId: "co1", seen: false }))

  it("checks first, without claiming anything", async () => {
    checkStatus.mockReturnValue(new Promise(() => {}))
    const { hook, change, phase } = setup({
      returned: true,
      uid: null,
      authLoading: true,
      openCheckout: null,
    })
    expect(phase()).toBe("checking")
    change({ uid: "u1", authLoading: false, openCheckout: paidVisit })
    await settle()
    expect(hook.result.current.webPayment).toMatchObject({ phase: "checking", amount: 25 })
  })

  it("paid, though the webhook has already closed the visit; also after a reload", async () => {
    answers("paid", { amount: 25, payerEmail: "max@example.com" })
    for (let load = 0; load < 2; load++) {
      const { hook } = setup({ returned: true, openCheckout: null })
      await settle()
      expect(checkStatus).toHaveBeenLastCalledWith({ checkoutId: "co1" })
      expect(hook.result.current.webPayment).toMatchObject({ phase: "paid", amount: 25 })
      cleanup()
    }
  })

  it("approved: shown at once, without waiting for the money", async () => {
    answers("approved", { amount: 25, payerEmail: "max@example.com" })
    const { hook, onPaid } = setup({ returned: true, openCheckout: paidVisit })
    await settle()
    expect(hook.result.current.webPayment).toMatchObject({
      phase: "approved",
      amount: 25,
      payerEmail: "max@example.com",
    })
    expect(onPaid).toHaveBeenCalled()
  })

  it("an old address: the visit open now counts, not one shown as paid before", async () => {
    writeWebPaymentNote({ uid: "u1", checkoutId: "old", seen: true })
    answers("failed")
    setup({ returned: true, openCheckout: paidVisit })
    await settle()
    expect(checkStatus).toHaveBeenCalledWith({ checkoutId: "co1" })
    expect(checkStatus).not.toHaveBeenCalledWith({ checkoutId: "old" })
  })

  it("an old address doesn't hide an open visit that was never paid online", async () => {
    writeWebPaymentNote({ uid: "u1", checkoutId: "old", seen: true })
    const { dropReturn, phase } = setup({ returned: true, openCheckout: visit })
    expect(phase()).toBeNull()
    await settle()
    expect(phase()).toBeNull()
    expect(checkStatus).not.toHaveBeenCalled()
    expect(dropReturn).toHaveBeenCalled()
  })

  it("failed: the donation is back, and trying again leaves for Wallee", async () => {
    answers("failed", { amount: 25, tip: 4 })
    const { hook, onTipRestored, phase } = setup({ returned: true, openCheckout: paidVisit })
    await settle()
    expect(hook.result.current.webPayment).toMatchObject({ phase: "failed", amount: 25 })
    expect(onTipRestored).toHaveBeenCalledWith(4)

    act(() => void hook.result.current.start())
    expect(hook.result.current.webPayment).toMatchObject({ phase: "starting", retry: true })
    expect(hook.result.current.webPaymentShown).toBe(true)
    await settle()
    expect(openPage).toHaveBeenCalledOnce()
    await settle(REDIRECT_STUCK_MS)
    expect(phase()).toBe("failed")
  })

  it("going back to the visit takes the return out of the address", async () => {
    answers("failed")
    const { hook, dropReturn, phase } = setup({ returned: true, openCheckout: paidVisit })
    await settle()
    act(() => hook.result.current.clear())
    expect(phase()).toBeNull()
    expect(dropReturn).toHaveBeenCalled()
  })

  it("having left the page, the address is no longer ours", async () => {
    answers("paid")
    const { hook, dropReturn, phase } = setup({ returned: true, openCheckout: paidVisit })
    await settle()
    act(() => hook.result.current.forget())
    expect(phase()).toBeNull()
    expect(dropReturn).not.toHaveBeenCalled()
  })

  it("having left while it was checked, the answer no longer takes the person back", async () => {
    let answer: (value: object) => void = () => {}
    checkStatus.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { hook, dropReturn, onPaid, phase } = setup({ returned: true, openCheckout: paidVisit })
    await settle()
    act(() => hook.result.current.forget())
    answer({ data: { status: "paid", amount: 25 } })
    await settle()
    expect(phase()).toBeNull()
    expect(onPaid).not.toHaveBeenCalled()
    expect(dropReturn).not.toHaveBeenCalled()
  })

  it("undecided: calm after a while, and can be asked again", async () => {
    answers("pending", { payerEmail: "max@example.com" })
    const { hook, phase } = setup({ returned: true, openCheckout: paidVisit })
    await settle(PAYMENT_WATCH_MS)
    expect(phase()).toBe("pending")
    answers("paid")
    act(() => hook.result.current.recheck())
    expect(phase()).toBe("checking")
    await settle()
    expect(phase()).toBe("paid")
  })

  it.each([
    ["", null],
    [" and later machine time opens another", { id: "co2" }],
  ])("undecided until the webhook closes the visit%s", async (_name, openCheckout) => {
    answers("pending")
    const { hook, change, phase } = setup({ returned: true, openCheckout: paidVisit })
    await settle(PAYMENT_WATCH_MS)
    expect(phase()).toBe("pending")
    answers("paid")
    change({ openCheckout })
    await settle()
    expect(hook.result.current.webPayment).toMatchObject({ phase: "paid", checkoutId: "co1" })
  })

  it("no answer: says so instead of guessing", async () => {
    checkStatus.mockRejectedValue(
      Object.assign(new Error("x"), { code: "functions/unavailable" }),
    )
    const { phase } = setup({ returned: true, openCheckout: paidVisit })
    await settle(PAYMENT_WATCH_MS)
    expect(phase()).toBe("unreachable")
  })

  it.each([
    ["nobody is signed in", { uid: null }],
    ["another person is", { uid: "u2" }],
  ])("%s: asks nothing, shows nothing of the visit", async (_name, session) => {
    const { hook } = setup({ returned: true, openCheckout: null, ...session })
    await settle()
    expect(hook.result.current.webPayment).toEqual({
      phase: "elsewhere",
      checkoutId: null,
      amount: null,
      payerEmail: "",
    })
    expect(checkStatus).not.toHaveBeenCalled()
  })
})

describe("coming back later, without the return", () => {
  it("an open visit paid meanwhile is shown as paid", async () => {
    answers("paid", { amount: 25 })
    const { onPaid, phase } = setup({ openCheckout: paidVisit })
    expect(phase()).toBe("checking")
    await settle()
    expect(phase()).toBe("paid")
    expect(onPaid).toHaveBeenCalled()
  })

  it.each(["failed", "pending", "none"])("%s: the visit goes on, donation included", async (status) => {
    answers(status, { tip: 4 })
    const { onTipRestored, phase } = setup({ openCheckout: paidVisit })
    await settle()
    expect(phase()).toBeNull()
    expect(onTipRestored).toHaveBeenCalledWith(4)
  })

  it.each([
    ["", null],
    [" beside another open one", { id: "co2" }],
  ])("a visit already closed is shown once%s", async (_name, openCheckout) => {
    writeWebPaymentNote({ uid: "u1", checkoutId: "co1", seen: false })
    answers("paid")
    const first = setup({ openCheckout })
    await settle()
    expect(first.phase()).toBe("paid")
    cleanup()
    checkStatus.mockClear()
    const second = setup({ openCheckout })
    await settle()
    expect(second.phase()).toBeNull()
    expect(checkStatus).not.toHaveBeenCalled()
  })

  it("a visit nobody paid online asks nothing", async () => {
    setup()
    await settle()
    expect(checkStatus).not.toHaveBeenCalled()
  })

  it("nor does the kiosk", async () => {
    const { phase, hook } = setup({ enabled: false, returned: true, openCheckout: paidVisit })
    act(() => void hook.result.current.start())
    await settle()
    expect(phase()).toBeNull()
    expect(checkStatus).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })
})
