// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * runStartOver — the shared reset primitive (issue #415). Both the in-page
 * "Von vorne beginnen" and the kiosk chrome "Neuer Checkout" route through it,
 * so it must give the same strong wipe: in the kiosk, clear the volatile
 * Electron partition via bridge.resetSession() BEFORE the reload.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  claimForBadge,
  forgetPageReplacementForTest,
  holdResetFor,
  TAP_CHECK_TIMEOUT_MS,
} from "./page-replacement"
import { RESET_STEP_TIMEOUT_MS, runStartOver } from "./start-over"
import {
  APPROVAL_REPORT_FLUSH_MS,
  trackTerminalReport,
} from "./pending-terminal-report"

afterEach(() => {
  vi.restoreAllMocks()
  forgetPageReplacementForTest()
})

function makeDeps(over: Record<string, unknown> = {}) {
  return {
    signOut: vi.fn(async () => {}),
    bridgeAvailable: false,
    resetSession: vi.fn(async () => {}),
    reload: vi.fn(),
    kiosk: false,
    ...over,
  }
}

describe("runStartOver", () => {
  it("lets a terminal approval report finish before the wipe (#812)", async () => {
    const order: string[] = []
    let finishReport: () => void = () => {}
    trackTerminalReport(
      new Promise<void>((resolve) => {
        finishReport = () => {
          order.push("report")
          resolve()
        }
      }),
    )
    const deps = makeDeps({ signOut: vi.fn(async () => void order.push("signOut")) })
    const done = runStartOver(deps)
    await Promise.resolve()
    expect(order).toEqual([])
    finishReport()
    await done
    expect(order).toEqual(["report", "signOut"])
  })

  it("wipes anyway when the report hangs", async () => {
    vi.useFakeTimers()
    try {
      let finishReport = () => {}
      trackTerminalReport(new Promise<void>((resolve) => (finishReport = resolve)))
      const deps = makeDeps()
      const done = runStartOver(deps)
      await vi.advanceTimersByTimeAsync(APPROVAL_REPORT_FLUSH_MS)
      await done
      expect(deps.reload).toHaveBeenCalledWith("/checkin")
      // Or every later reset in this file waits for it too.
      finishReport()
    } finally {
      vi.useRealTimers()
    }
  })

  it("reloads anyway when a step hangs", async () => {
    vi.useFakeTimers()
    vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const never = () => new Promise<void>(() => {})
      const deps = makeDeps({
        signOut: never,
        bridgeAvailable: true,
        resetSession: never,
        kiosk: true,
        startedHint: "Zoë",
        wall: "f6edd8",
      })
      void runStartOver(deps)
      await vi.advanceTimersByTimeAsync(2 * RESET_STEP_TIMEOUT_MS)
      expect(deps.reload).toHaveBeenCalledWith(
        "/checkin?kiosk&started=Zo%C3%AB&wall=f6edd8",
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it("signs out and hard-reloads to /checkin in a browser tab", async () => {
    const deps = makeDeps()
    await runStartOver(deps)
    expect(deps.signOut).toHaveBeenCalledTimes(1)
    expect(deps.resetSession).not.toHaveBeenCalled()
    expect(deps.reload).toHaveBeenCalledWith("/checkin")
  })

  it("wipes the kiosk partition via resetSession BEFORE reload", async () => {
    const order: string[] = []
    const deps = makeDeps({
      bridgeAvailable: true,
      kiosk: true,
      resetSession: vi.fn(async () => {
        order.push("reset")
      }),
      reload: vi.fn(() => {
        order.push("reload")
      }),
    })
    await runStartOver(deps)
    expect(deps.resetSession).toHaveBeenCalledTimes(1)
    expect(order).toEqual(["reset", "reload"])
    expect(deps.reload).toHaveBeenCalledWith("/checkin?kiosk")
  })

  it("still reloads when resetSession rejects (tolerant wipe)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const deps = makeDeps({
      bridgeAvailable: true,
      resetSession: vi.fn(async () => {
        throw new Error("boom")
      }),
    })
    await runStartOver(deps)
    expect(deps.reload).toHaveBeenCalledWith("/checkin")
  })

  it("still reloads when signOut rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const deps = makeDeps({
      signOut: vi.fn(async () => {
        throw new Error("nope")
      }),
    })
    await runStartOver(deps)
    expect(deps.reload).toHaveBeenCalledWith("/checkin")
  })

  // Issue #732: the start-screen toast's first name survives the wipe only
  // in the URL.
  it("carries the started hint into the kiosk reload target", async () => {
    const deps = makeDeps({ bridgeAvailable: true, kiosk: true })
    await runStartOver({ ...deps, startedHint: "Zoë Müller" })
    expect(deps.reload).toHaveBeenCalledWith(
      "/checkin?kiosk&started=Zo%C3%AB%20M%C3%BCller",
    )
  })

  it("carries the cancelled hint too", async () => {
    const deps = makeDeps({ bridgeAvailable: true, kiosk: true })
    await runStartOver({ ...deps, cancelledHint: true })
    expect(deps.reload).toHaveBeenCalledWith("/checkin?kiosk&cancelled")
  })

  it("carries the hint of a badge that was only tried", async () => {
    const deps = makeDeps({ bridgeAvailable: true, kiosk: true })
    await runStartOver({ ...deps, triedHint: "Zoë" })
    expect(deps.reload).toHaveBeenCalledWith("/checkin?kiosk&tried=Zo%C3%AB")
  })

  it("leaves the page to a badge tapped during the wipe", async () => {
    const deps = makeDeps({
      bridgeAvailable: true,
      // Its lookup is answered only after the wipe.
      resetSession: vi.fn(async () =>
        holdResetFor(
          new Promise<void>((resolve) =>
            setTimeout(() => {
              claimForBadge()
              resolve()
            }),
          ),
        ),
      ),
    })
    await runStartOver(deps)
    expect(deps.reload).not.toHaveBeenCalled()
    await runStartOver(deps)
    expect(deps.signOut).toHaveBeenCalledOnce()
  })

  it("waits for a badge tapped during the wait too, but not for ever", async () => {
    vi.useFakeTimers()
    try {
      const deps = makeDeps()
      const lookup = (ms: number) =>
        new Promise<void>((resolve) => setTimeout(resolve, ms))
      holdResetFor(lookup(1_000))
      const done = runStartOver(deps)
      await vi.advanceTimersByTimeAsync(500)
      holdResetFor(lookup(1_500))
      await vi.advanceTimersByTimeAsync(1_000)
      expect(deps.reload).not.toHaveBeenCalled()
      holdResetFor(new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(TAP_CHECK_TIMEOUT_MS - 1_500)
      await done
      expect(deps.reload).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it("resets anyway when that lookup leads nowhere, or hangs", async () => {
    const deps = makeDeps()
    holdResetFor(Promise.reject(new Error("offline")))
    await runStartOver(deps)
    expect(deps.reload).toHaveBeenCalledOnce()

    vi.useFakeTimers()
    try {
      holdResetFor(new Promise(() => {}))
      const done = runStartOver(deps)
      // Up to the wait itself first.
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(TAP_CHECK_TIMEOUT_MS)
      await done
      expect(deps.reload).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("omits the hint param when there is no name", async () => {
    const deps = makeDeps({ kiosk: true })
    await runStartOver({ ...deps, startedHint: null })
    expect(deps.reload).toHaveBeenCalledWith("/checkin?kiosk")
  })
})
