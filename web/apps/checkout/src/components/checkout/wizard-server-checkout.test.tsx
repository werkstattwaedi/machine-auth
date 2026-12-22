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
  userDoc: {
    id: "u1",
    firstName: "Ada",
    lastName: "L",
    userType: "erwachsen",
    usageGroups: ["intern"],
  },
}
vi.mock("@modules/lib/auth", () => ({ useAuth: () => authValue }))
let closePayload: () => Promise<{ personsPayload: { name: string }[] }>
const noTag = { tokenUser: null, isTagAuth: false, loading: false, error: null }
vi.mock("@modules/lib/token-auth", () => ({ useTokenAuth: () => noTag }))
vi.mock("@modules/lib/use-bridge", () => ({ useBridge: () => stable.bridge }))
const close = vi.hoisted(() => vi.fn(async () => ({ data: { billId: "b1" } })))
vi.mock("@modules/lib/rpc", () => ({ prewarm: vi.fn(), rpcCallable: () => close }))
vi.mock("./use-terminal-payment", () => ({
  TERMINAL_BUSY_PHASES: new Set(),
  useTerminalPayment: ({
    buildClosePayload,
  }: {
    buildClosePayload: () => Promise<{ personsPayload: { name: string }[] }>
  }) => {
    closePayload = buildClosePayload
    return { terminal: null, clear: vi.fn() }
  },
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
/** What the server has under the id written to; `refusal` = it says no. */
let stored: { status: string; persons: object[] }
let refusal: Error | null
const written: { id: string; persons: { name: string }[] }[] = []
type Options = { mapError: (err: unknown) => unknown }
const refuse = (options: Options) => {
  if (refusal) throw options.mapError(refusal)
}
const mutation = {
  add: vi.fn(async (_ref: unknown, _data: unknown, options: Options) => {
    refuse(options)
    return { id: "second" }
  }),
  update: vi.fn(async () => {}),
  transact: vi.fn(
    async (
      ref: { id: string },
      change: (doc: object) => { persons: { name: string }[] } | null,
      options: Options,
    ) => {
      refuse(options)
      const data = change(stored)
      if (data) written.push({ id: ref.id, persons: data.persons })
    },
  ),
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
  stored = { status: "open", persons: [] }
  refusal = null
  written.length = 0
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
    expect(written).toEqual([
      { id: "made", persons: [expect.objectContaining({ name: "Ada L" })] },
    ])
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

  it("a purchase already on it keeps its buyer, once", async () => {
    vi.useFakeTimers()
    stored.persons = [
      { name: "Ada L", email: "", userType: "erwachsen", usageType: "materialbezug", userRef: { id: "u1" } },
    ]
    const { result } = wizard()
    act(() => expectServerCheckout("made", "u1"))
    act(() => vi.advanceTimersByTime(SERVER_CHECKOUT_WAIT_MS))
    await act(() => result.current.persistPersons())
    expect(written[0].persons).toEqual([
      expect.objectContaining({ name: "Ada L", usageType: "regular" }),
    ])
  })

  it("closed before it was ever shown: the next one is a new one", async () => {
    vi.useFakeTimers()
    const { result } = wizard()
    act(() => expectServerCheckout("made", "u1"))
    act(() => vi.advanceTimersByTime(SERVER_CHECKOUT_WAIT_MS))
    refusal = Object.assign(new Error(), { code: "permission-denied" })
    await expect(act(() => result.current.persistPersons())).rejects.toThrow()
    refusal = null
    await act(() => result.current.persistPersons())
    expect(mutation.add).toHaveBeenCalledOnce()
  })

  it("the same when it was an item that was refused", async () => {
    const { result } = wizard()
    act(() => expectServerCheckout("made", "u1"))
    refusal = Object.assign(new Error(), { code: "permission-denied" })
    await act(() => result.current.addItem({ workshop: "holz" } as CheckoutItemLocal))
    expect(result.current.pendingCheckout).toBe(false)
  })

  it("nothing is paid before it is there", async () => {
    const { result } = wizard()
    act(() => expectServerCheckout("made", "u1"))
    expect(await act(() => result.current.submitCheckout("rechnung"))).toBeNull()
    expect(close).not.toHaveBeenCalled()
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

describe("the persons of a running visit", () => {
  const ada = {
    name: "Ada L",
    email: "",
    userType: "erwachsen",
    usageType: "regular",
    userRef: { id: "u1" },
  }
  const running = (...persons: object[]) => {
    stored = { status: "open", persons }
    open = {
      data: [{ id: "one", ...stored, usageType: "regular", workshopsVisited: [] }],
      loading: false,
    }
    return wizard()
  }

  it("can't be paid for while somebody is only half filled in", async () => {
    const { result } = running(ada)
    expect(result.current.rosterIncomplete).toBe(false)
    await act(async () => result.current.editPersons({ type: "ADD_PERSON" }))
    expect(result.current.rosterIncomplete).toBe(true)
    expect(await act(() => result.current.saveRosterNow())).toBe(false)
    const id = result.current.persons[1].id
    await act(async () =>
      result.current.editPersons({
        type: "UPDATE_PERSON",
        id,
        updates: { firstName: "Bo ", lastName: "M" },
      }),
    )
    expect(result.current.rosterIncomplete).toBe(false)
    expect(await act(() => result.current.saveRosterNow())).toBe(true)
    // One name everywhere: a second space would make it another person's.
    expect(written.at(-1)?.persons.map((p) => p.name)).toEqual(["Ada L", "Bo M"])
    expect((await closePayload()).personsPayload.map((p) => p.name)).toEqual([
      "Ada L",
      "Bo M",
    ])
  })

  it("nor with somebody beside an owner who checks in alone", () => {
    const { result } = running(
      { ...ada, usageType: "intern" },
      { ...ada, name: "Bo M", userRef: undefined },
    )
    expect(result.current.rosterIncomplete).toBe(true)
  })
})

it("an edit made while the visit is being created waits for it", async () => {
  const { result, rerender } = wizard()
  let arrive = () => {}
  mutation.add.mockImplementationOnce(
    () => new Promise((r) => (arrive = () => r({ id: "one" }))),
  )
  let created: Promise<void>
  act(() => void (created = result.current.persistPersons()))
  // The query shows it before the server has it.
  const [persons] = mutation.add.mock.calls.map(
    ([, data]) => (data as { persons: object[] }).persons,
  )
  open = {
    data: [{ id: "one", status: "open", persons, usageType: "regular", workshopsVisited: [] }],
    loading: false,
  }
  rerender()
  await act(async () =>
    result.current.editPersons({
      type: "UPDATE_PERSON",
      id: result.current.persons[0].id,
      updates: { usageType: "ermaessigt" },
    }),
  )
  expect(mutation.transact).not.toHaveBeenCalled()
  stored = { status: "open", persons }
  await act(async () => {
    arrive()
    await created
  })
  expect(written).toEqual([
    { id: "one", persons: [expect.objectContaining({ usageType: "ermaessigt" })] },
  ])
})
