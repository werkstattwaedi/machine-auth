// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * KioskGreeting — the greeting screen wired to the wizard (#872): what the
 * countdown and the two buttons do, and that nothing starts twice. Where a tap
 * leads is greeting-flow.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { KioskGreeting as Greeting } from "@oww/shared"
import { GREETING_WALL_TIMING } from "@modules/components/greeting/greeting-wall"
import { KioskGreeting } from "./kiosk-greeting"
import { useKioskGreeting } from "./kiosk-greeting-context"
import {
  claimForBadge,
  forgetPageReplacementForTest,
  pendingReset,
} from "./page-replacement"
import { getKioskSessionState, startPendingVisit } from "./kiosk-session-guard"
import { STARTED_TOAST_ID } from "./start-screen-messages"

const mockNavigate = vi.fn()
let mockSearch: Record<string, string> = {}
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => ({ pathname: "/checkin" }),
  useSearch: () => mockSearch,
}))
const mockBridge = { available: true }
vi.mock("@modules/lib/use-bridge", () => ({ useBridge: () => mockBridge }))
let toastsUp: Array<{ id: string }> = []
const dismissToast = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    getToasts: () => toastsUp,
    dismiss: (id: string) => dismissToast(id),
  },
}))

let tokenUser: object | null = null
vi.mock("@modules/lib/token-auth", () => ({
  subscribeKioskSession: () => () => {},
  getKioskTokenUser: () => tokenUser,
}))

const greeting: Greeting = {
  layout: "standard",
  title: "Hoi",
  line: "",
  tiles: null,
  illustrationSvg: null,
  tint: "#f6edd8",
  howto: null,
  countdownSeconds: 5,
}

const makeCtx = () => ({
  kiosk: true,
  picc: "p1",
  tagAuthLoading: true,
  tagAuthError: null as string | null,
  identifiedByBadge: false,
  identifiedFirstName: null as string | null,
  identifiedUserRef: null,
  persons: [],
  openCheckout: null as object | null,
  openCheckoutLoading: false,
  saveCompanions: vi.fn().mockResolvedValue([]),
  persistPersons: vi.fn().mockResolvedValue(undefined),
  startOver: vi.fn().mockResolvedValue(undefined),
})
let ctx = makeCtx()
vi.mock("./wizard-context", () => ({ useWizardContext: () => ctx }))

function Page() {
  const { startScreen } = useKioskGreeting()
  return <p>{startScreen ? "start screen" : "check-in"}</p>
}
const ui = () => (
  <KioskGreeting menu={null}>
    <Page />
  </KioskGreeting>
)
const wall = () => screen.getByTestId("greeting-wall").dataset.phase
const button = (kind: "secondary" | "start") =>
  screen.getAllByRole("button")[kind === "start" ? 1 : 0]
const after = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

/** The badge is known by now, its greeting on the wall. */
function greet(over: Partial<Greeting> = {}) {
  const view = render(ui())
  tokenUser = { tap: "p1", tokenId: "t1", profileComplete: true, greeting: { ...greeting, ...over } }
  ctx = {
    ...ctx,
    tagAuthLoading: false,
    identifiedByBadge: true,
    identifiedFirstName: "Andrea",
  }
  view.rerender(ui())
  return view
}
const COUNTDOWN = GREETING_WALL_TIMING.greeting + 5_000
/** The steps of a start that went through; React renders between them. */
async function leave() {
  await after(GREETING_WALL_TIMING.startedHold)
  await after(GREETING_WALL_TIMING.bare)
}

beforeEach(() => {
  vi.useFakeTimers()
  ctx = makeCtx()
  tokenUser = null
  forgetPageReplacementForTest()
  mockSearch = {}
  mockBridge.available = true
  toastsUp = []
  dismissToast.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  mockNavigate.mockReset()
})

describe("KioskGreeting", () => {
  it("is only the page outside the kiosk app", () => {
    mockBridge.available = false
    render(ui())
    expect(screen.queryByTestId("greeting-wall")).toBeNull()
  })

  it("a tap clears the toasts of the person before, but a started visit's", () => {
    toastsUp = [{ id: "kiosk-farewell" }, { id: STARTED_TOAST_ID }, { id: "x" }]
    greet()
    expect(dismissToast.mock.calls).toEqual([["kiosk-farewell"], ["x"]])
  })

  it("greets; the page below can't be used and looks like the start screen", () => {
    greet()
    expect(wall()).toBe("greeting")
    expect(screen.getByText("start screen").closest("[inert]")).not.toBeNull()
  })

  it("starts by itself, then resets under the bare wall", async () => {
    greet()
    await after(COUNTDOWN - 1)
    expect(ctx.persistPersons).not.toHaveBeenCalled()
    await after(1)
    expect(ctx.persistPersons).toHaveBeenCalledOnce()
    await after(GREETING_WALL_TIMING.startedHold)
    expect(wall()).toBe("bare")
    expect(ctx.startOver).not.toHaveBeenCalled()
    await after(GREETING_WALL_TIMING.bare)
    expect(ctx.startOver).toHaveBeenCalledExactlyOnceWith({
      startedHint: "Andrea",
      wall: "f6edd8",
    })
    await after(60_000)
    expect(wall()).toBe("bare")
    // Until the reload the check-in must not show.
    expect(screen.getByText("start screen")).toBeTruthy()
  })

  it("starts once, however often it is pressed", async () => {
    greet()
    await after(COUNTDOWN - 10)
    fireEvent.click(button("start"))
    fireEvent.click(button("start"))
    await leave()
    await after(COUNTDOWN)
    expect(ctx.persistPersons).toHaveBeenCalledOnce()
    expect(ctx.startOver).toHaveBeenCalledOnce()
  })

  it("starts nothing once a key press has stopped the countdown", async () => {
    greet()
    fireEvent.keyDown(document.body, { key: "a" })
    await after(COUNTDOWN * 2)
    expect(ctx.persistPersons).not.toHaveBeenCalled()
    expect(wall()).toBe("greeting")
    expect(getKioskSessionState()).toMatchObject({
      autoStartPending: false,
      onCheckinScreen: true,
    })
  })

  it("greets without a countdown when a key was pressed during the check", async () => {
    const view = render(ui())
    expect(wall()).toBe("loading")
    fireEvent.keyDown(document.body, { key: "a" })
    tokenUser = { tap: "p1", profileComplete: true, greeting }
    ctx = { ...ctx, tagAuthLoading: false, identifiedByBadge: true }
    view.rerender(ui())
    expect(wall()).toBe("greeting")
    await after(COUNTDOWN * 2)
    expect(ctx.persistPersons).not.toHaveBeenCalled()
  })

  it.each([
    ["another tap's session", { picc: "p2" }],
    ["this very tap, read back from the history", { tagAuthError: "replay" }],
  ])("a failed check doesn't bring the greeting back: %s", (_name, over) => {
    ctx = { ...ctx, ...over }
    greet()
    expect(wall()).toBe("idle")
  })

  it("announces the reset before the wall leaves, and keeps it for a next badge", async () => {
    greet()
    fireEvent.click(button("start"))
    await after(0)
    expect(wall()).toBe("greeting")
    expect(pendingReset()).toEqual({
      hints: { startedHint: "Andrea" },
      tokenId: "t1",
    })
    claimForBadge("/checkin")
    await leave()
    expect(wall()).toBe("switching")
    expect(ctx.startOver).not.toHaveBeenCalled()
  })

  it("a failed start leaves the greeting, without its countdown", async () => {
    ctx.persistPersons.mockRejectedValueOnce(new Error("offline"))
    greet()
    await after(COUNTDOWN * 3)
    expect(ctx.persistPersons).toHaveBeenCalledOnce()
    expect(wall()).toBe("greeting")
    fireEvent.click(button("start"))
    await leave()
    expect(ctx.startOver).toHaveBeenCalledOnce()
  })

  it("the second button leads to the check-in, for good", async () => {
    greet()
    fireEvent.click(button("secondary"))
    expect(wall()).toBe("visit")
    expect(screen.getByText("check-in")).toBeTruthy()
    await after(COUNTDOWN * 2)
    expect(wall()).toBe("idle")
    expect(ctx.persistPersons).not.toHaveBeenCalled()
    expect(ctx.startOver).not.toHaveBeenCalled()
  })

  it("a first badge starts nothing by itself and can just be put away", async () => {
    greet({ countdownSeconds: null })
    await after(60_000)
    expect(ctx.persistPersons).not.toHaveBeenCalled()
    fireEvent.click(button("secondary"))
    await after(GREETING_WALL_TIMING.bare)
    expect(ctx.persistPersons).not.toHaveBeenCalled()
    expect(ctx.startOver).toHaveBeenCalledExactlyOnceWith({
      triedHint: "Andrea",
      wall: "f6edd8",
    })
  })

  it("a second badge starts the visit and keeps the wall; nothing else resets", async () => {
    greet()
    await after(2_000)
    await act(async () => expect(await startPendingVisit()).toBe("Andrea"))
    expect(wall()).toBe("switching")
    expect(getKioskSessionState().onGreeting).toBe(true)
    await after(COUNTDOWN * 2)
    expect(ctx.persistPersons).toHaveBeenCalledOnce()
    expect(ctx.startOver).not.toHaveBeenCalled()
  })

  it("comes back, stopped, when that start fails", async () => {
    ctx.persistPersons.mockRejectedValue(new Error("offline"))
    greet()
    await act(() => expect(startPendingVisit()).rejects.toThrow())
    expect(wall()).toBe("greeting")
    await after(COUNTDOWN * 2)
    expect(ctx.persistPersons).toHaveBeenCalledOnce()
  })

  it("with half a badge in the address, the wall doesn't wait for its check", () => {
    mockSearch = { kiosk: "", picc: "p1", wall: "f6edd8" }
    ctx = { ...ctx, tagAuthLoading: false }
    render(ui())
    expect(wall()).toBe("bare")
  })

  it("after a reset, takes the wall back into the start screen", async () => {
    mockSearch = { kiosk: "", started: "Andrea", wall: "f6edd8" }
    ctx = { ...ctx, picc: "", tagAuthLoading: false }
    render(ui())
    expect(wall()).toBe("bare")
    const root = screen.getByTestId("greeting-wall")
    expect(root.style.getPropertyValue("--tint")).toBe("#f6edd8")
    await after(0)
    expect(wall()).toBe("leaving")
    await after(GREETING_WALL_TIMING.leaving)
    expect(wall()).toBe("idle")
  })

  it("the page takes no click right after «Zu meinem Besuch»", async () => {
    greet()
    fireEvent.click(button("secondary"))
    const page = () => screen.getByText("check-in").closest("[inert]")
    await after(GREETING_WALL_TIMING.visit)
    expect(wall()).toBe("idle")
    expect(page()).not.toBeNull()
    await after(400)
    expect(page()).toBeNull()
  })

  it("on the second badge's page, says whose visit started and tidies the address", () => {
    mockSearch = { kiosk: "", picc: "p1", cmac: "c1", wall: "", started: "Ada" }
    render(ui())
    expect(wall()).toBe("switching")
    expect(mockNavigate).not.toHaveBeenCalled()
    cleanup()
    greet()
    expect(screen.getByText(/Ada/)).toBeTruthy()
    const { to, search, replace } = mockNavigate.mock.lastCall![0]
    expect({ to, replace }).toEqual({ to: ".", replace: true })
    // What has come into the address since stays, their own `started` too.
    expect(search({ kiosk: "", picc: "p2", started: "Bo", wall: "" })).toEqual({
      kiosk: "",
      picc: "p2",
      started: "Bo",
    })
    expect(search(mockSearch).started).toBeUndefined()
  })
})
