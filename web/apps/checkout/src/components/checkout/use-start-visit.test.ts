// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Starting a visit at the kiosk (#872): one write for the countdown, the
 * button and a second badge; what the kiosk answers when a badge is tapped.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import { getKioskSessionState, startPendingVisit } from "./kiosk-session-guard"
import {
  START_HANDOFF_TIMEOUT_MS,
  START_SLOW_MS,
  useStartVisit,
  type StartVisitScreen,
} from "./use-start-visit"

const toastError = vi.fn()
const toastDismiss = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastError(...args),
    dismiss: (...args: unknown[]) => toastDismiss(...args),
  },
}))

const roster = [{ id: "p1", savedPersonId: "s1" }]
const ctx = {
  persons: [],
  identifiedFirstName: "Andrea",
  identifiedUserRef: { id: "u1" },
  openCheckoutLoading: false,
  saveCompanions: vi.fn(),
  persistPersons: vi.fn(),
}
vi.mock("./wizard-context", () => ({ useWizardContext: () => ctx }))

beforeEach(() => {
  ctx.openCheckoutLoading = false
  ctx.saveCompanions.mockReset().mockResolvedValue(roster)
  ctx.persistPersons.mockReset().mockResolvedValue(undefined)
  toastError.mockReset()
  toastDismiss.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const greeting: StartVisitScreen = {
  active: true,
  countdownRunning: true,
  unstarted: true,
  onGreeting: true,
}
const mount = (screen: Partial<StartVisitScreen> = {}) =>
  renderHook(() => useStartVisit({ ...greeting, ...screen }))

describe("useStartVisit", () => {
  it("saves the companions, then opens the checkout with them", async () => {
    const { result } = mount()
    await act(async () => expect(await result.current.start()).toBe("started"))
    expect(ctx.persistPersons).toHaveBeenCalledExactlyOnceWith({ persons: roster })
  })

  it("never starts twice, and stays busy until the reset", async () => {
    const { result } = mount()
    await act(async () => {
      const both = [result.current.start(), result.current.start()]
      expect(await Promise.all(both)).toEqual(["started", "ignored"])
    })
    expect(ctx.persistPersons).toHaveBeenCalledOnce()
    expect(result.current.busy).toBe(true)
  })

  it("starts nothing before the open-checkout query has answered", async () => {
    ctx.openCheckoutLoading = true
    const { result } = mount()
    await act(async () => expect(await result.current.start()).toBe("ignored"))
    expect(ctx.saveCompanions).not.toHaveBeenCalled()
    expect(getKioskSessionState().autoStartPending).toBe(false)
  })

  it("says that nothing is started yet for as long as the answer is missing", async () => {
    vi.useFakeTimers()
    let answer = () => {}
    ctx.persistPersons.mockReturnValue(new Promise<void>((r) => (answer = r)))
    const { result } = mount()
    let outcome: Promise<unknown>
    act(() => {
      outcome = result.current.start()
    })
    await act(() => vi.advanceTimersByTimeAsync(START_SLOW_MS))
    const { id, duration } = toastError.mock.calls[0][1]
    expect(duration).toBe(Infinity)
    expect(toastDismiss).not.toHaveBeenCalled()
    answer()
    await act(async () => expect(await outcome).toBe("started"))
    expect(toastDismiss).toHaveBeenCalledWith(id)
  })

  it("can be tried again after a failure", async () => {
    ctx.persistPersons.mockRejectedValueOnce(new Error("offline"))
    const { result } = mount()
    await act(async () => expect(await result.current.start()).toBe("failed"))
    expect(result.current.busy).toBe(false)
    await act(async () => expect(await result.current.start()).toBe("started"))
  })
})

describe("a second badge", () => {
  it.each([
    ["while the countdown runs", {}, true, false],
    ["once it was stopped", { countdownRunning: false }, false, true],
    ["on its way out", { countdownRunning: false, unstarted: false }, false, false],
  ])("%s", (_name, screen, autoStartPending, onCheckinScreen) => {
    mount(screen)
    expect(getKioskSessionState()).toMatchObject({
      autoStartPending,
      onCheckinScreen,
      onGreeting: true,
      holderFirstName: "Andrea",
    })
  })

  it("asks only the screen in front", () => {
    mount({ active: false })
    expect(getKioskSessionState().autoStartPending).toBe(false)
  })

  it("joins a start under way and takes over the reset", async () => {
    let land = () => {}
    ctx.persistPersons.mockReturnValue(new Promise<void>((r) => (land = r)))
    const { result } = mount({ countdownRunning: false })
    await act(async () => {
      const pressed = result.current.start()
      expect(getKioskSessionState().autoStartPending).toBe(true)
      const tapped = startPendingVisit()
      await vi.waitFor(() => expect(ctx.persistPersons).toHaveBeenCalled())
      land()
      expect(await tapped).toBe("Andrea")
      expect(await pressed).toBe("handedOff")
    })
    expect(ctx.persistPersons).toHaveBeenCalledOnce()
  })

  it("doesn't wait forever for a write that never settles", async () => {
    vi.useFakeTimers()
    ctx.persistPersons.mockReturnValue(new Promise<void>(() => {}))
    const onHandOffFailed = vi.fn()
    mount({ countdownRunning: false, onHandOffFailed })
    const tapped = expect(startPendingVisit()).rejects.toThrow()
    await act(() => vi.advanceTimersByTimeAsync(START_HANDOFF_TIMEOUT_MS))
    await tapped
    expect(toastError).toHaveBeenCalledOnce()
    expect(onHandOffFailed).toHaveBeenCalledOnce()
    // The next tap asks instead of joining the stalled write again.
    expect(getKioskSessionState()).toMatchObject({
      autoStartPending: false,
      onCheckinScreen: true,
    })
  })
})
