// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The provider's open checkout, with the query's answers given by hand: a
 * checkout the server has just made shows up a moment after the call that made
 * it, and nothing may open a second one in between.
 */

import { act, cleanup, renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CheckoutItemLocal } from "@/components/usage/inline-rows"
import type { PricingConfig } from "@modules/lib/workshop-config"

const stable = vi.hoisted(() => ({
  db: {},
  functions: {},
  auth: { currentUser: { uid: "u1" } },
  bridge: { available: false },
  none: { data: [], loading: false },
}))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@modules/lib/firebase-context", () => ({
  useDb: () => stable.db,
  useFunctions: () => stable.functions,
  useFirebaseAuth: () => stable.auth,
}))
const authValue = {
  user: { uid: "u1", isAnonymous: false },
  userDoc: { id: "u1", firstName: "Ada", lastName: "L", userType: "erwachsen" },
}
vi.mock("@modules/lib/auth", () => ({ useAuth: () => authValue }))
const noTag = { tokenUser: null, isTagAuth: false, loading: false, error: null }
vi.mock("@modules/lib/token-auth", () => ({ useTokenAuth: () => noTag }))
vi.mock("@modules/lib/use-bridge", () => ({ useBridge: () => stable.bridge }))
vi.mock("@modules/lib/rpc", () => ({ prewarm: vi.fn(), rpcCallable: vi.fn() }))
vi.mock("./use-terminal-payment", () => ({
  TERMINAL_BUSY_PHASES: new Set(),
  useTerminalPayment: () => ({ terminal: null, clear: vi.fn() }),
}))
vi.mock("firebase/firestore", async (original) => ({
  ...(await original<object>()),
  where: (...args: unknown[]) => args.join(" "),
  orderBy: (...args: unknown[]) => args.join(" "),
}))
vi.mock("@modules/lib/firestore-helpers", async (original) => {
  const path =
    (name: string) =>
    (_db: unknown, ...ids: string[]) => ({ path: [name, ...ids].join("/"), id: ids.at(-1) })
  return Object.fromEntries(
    Object.keys(await original<object>()).map((name) => [name, path(name)]),
  )
})
let open: { data: object[]; loading: boolean }
vi.mock("@modules/lib/firestore", () => ({
  useDocument: () => ({ data: null }),
  useCollection: (ref: { path: string } | null, ...query: string[]) =>
    ref?.path === "checkoutsCollection" && query.includes("status == open")
      ? open
      : stable.none,
}))
const mutation = {
  add: vi.fn(async () => ({ id: "second" })),
  update: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
}
vi.mock("@modules/hooks/use-firestore-mutation", () => ({
  useFirestoreMutation: () => mutation,
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

import {
  expectServerCheckout,
  forgetServerCheckout,
  SERVER_CHECKOUT_WAIT_MS,
} from "./server-checkout"
import { useWizardContext, WizardProvider } from "./wizard-context"

const pricingConfig = { workshops: {} } as PricingConfig
const wrapper = ({ children }: { children: ReactNode }) => (
  <WizardProvider kiosk={false} pricingConfig={pricingConfig}>
    {children}
  </WizardProvider>
)
const wizard = () => renderHook(() => useWizardContext(), { wrapper })

beforeEach(() => {
  open = { data: [], loading: false }
  vi.clearAllMocks()
})
afterEach(() => {
  cleanup()
  forgetServerCheckout()
  vi.useRealTimers()
})

describe("a checkout the server has just made", () => {
  it("holds everyone until the query shows it, then is the open one", async () => {
    const { result, rerender } = wizard()
    act(() => expectServerCheckout("made", "u1"))
    expect(result.current).toMatchObject({
      openCheckoutLoading: true,
      pendingCheckout: true,
    })
    await expect(result.current.persistPersons()).rejects.toThrow()
    expect(mutation.add).not.toHaveBeenCalled()

    open = { data: [{ id: "made", persons: [], workshopsVisited: [] }], loading: false }
    rerender()
    expect(result.current).toMatchObject({
      openCheckoutLoading: false,
      pendingCheckout: false,
      checkoutId: "made",
    })
    await act(() => result.current.persistPersons())
    expect(mutation.add).not.toHaveBeenCalled()
  })

  it("never shown: the person goes on, still in that checkout", async () => {
    vi.useFakeTimers()
    const { result } = wizard()
    act(() => expectServerCheckout("made", "u1"))
    act(() => vi.advanceTimersByTime(SERVER_CHECKOUT_WAIT_MS))
    expect(result.current.openCheckoutLoading).toBe(false)
    await act(() => result.current.persistPersons())
    expect(mutation.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: "made" }),
      expect.anything(),
      expect.anything(),
    )
    expect(mutation.add).not.toHaveBeenCalled()
  })

  it("an item added meanwhile goes into it", async () => {
    const { result } = wizard()
    act(() => expectServerCheckout("made", "u1"))
    await act(async () => {
      await result.current.addItem({ workshop: "holz" } as CheckoutItemLocal)
    })
    expect(mutation.add).toHaveBeenCalledOnce()
    expect(mutation.add).toHaveBeenCalledWith(
      expect.objectContaining({ path: "checkoutItemsCollection/made" }),
      expect.anything(),
      expect.anything(),
    )
  })

  it("is nobody else's", () => {
    const { result } = wizard()
    act(() => expectServerCheckout("made", "u2"))
    expect(result.current.openCheckoutLoading).toBe(false)
  })
})

it("two presses in the same tick open one visit", async () => {
  const { result } = wizard()
  await act(async () => {
    await Promise.all([
      result.current.persistPersons(),
      result.current.persistPersons(),
    ])
  })
  expect(mutation.add).toHaveBeenCalledOnce()
})

it("a press that still carries the page before the visit opens no second", async () => {
  const { result, rerender } = wizard()
  const before = result.current.persistPersons
  open = { data: [{ id: "one", persons: [], workshopsVisited: [] }], loading: false }
  rerender()
  await act(() => before())
  expect(mutation.add).not.toHaveBeenCalled()
})
