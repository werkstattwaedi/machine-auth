// @vitest-environment jsdom
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * One person's open visit on two devices, each with its own Firestore client
 * and the rules on: neither may undo what the other did (#872). A fake store
 * can't show the order in which answers and snapshots really come.
 */

import { act, cleanup, configure, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { disableNetwork, enableNetwork, type Firestore } from "firebase/firestore"
import { FirebaseProvider, type FirebaseServices } from "@modules/lib/firebase-context"
import type { PricingConfig } from "@modules/lib/workshop-config"
import {
  clearFirestore,
  getAdminFirestore,
  getTestEnvironment,
  setupEmulator,
  teardownEmulator,
} from "@modules/test/emulator-helper"
import type { CheckoutPerson } from "./use-checkout-state"

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@modules/lib/auth", () => {
  const value = {
    user: { uid: "ada", isAnonymous: false },
    userDoc: {
      id: "ada",
      firstName: "Ada",
      lastName: "L",
      email: "ada@example.com",
      userType: "erwachsen",
      permissions: {},
      roles: [],
    },
  }
  return { useAuth: () => value }
})
vi.mock("@modules/lib/token-auth", () => ({
  useTokenAuth: () => ({ tokenUser: null, isTagAuth: false, loading: false }),
}))
vi.mock("@modules/lib/use-bridge", () => ({ useBridge: () => ({ available: false }) }))
vi.mock("@modules/lib/rpc", () => ({ prewarm: vi.fn(), rpcCallable: vi.fn() }))
vi.mock("./use-terminal-payment", () => ({
  TERMINAL_BUSY_PHASES: new Set(),
  useTerminalPayment: () => ({ terminal: null, clear: vi.fn() }),
}))
const toastError = vi.hoisted(() => vi.fn())
vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }))

import { useWizardContext, WizardProvider } from "./wizard-context"

const checkout = () => getAdminFirestore().doc("checkouts/visit")
const storedPersons = async () =>
  (await checkout().get()).data()!.persons as {
    name: string
    usageType: string
    billingAddress?: { street: string }
  }[]
const inShort = (persons: { name: string; usageType: string }[]) =>
  persons.map((p) => `${p.name}: ${p.usageType}`)

async function device(knows = 2) {
  const db = getTestEnvironment()
    .authenticatedContext("ada")
    .firestore() as unknown as Firestore
  const services = {
    db,
    auth: { currentUser: { uid: "ada" } },
    functions: {},
  } as unknown as FirebaseServices
  const wrapper = ({ children }: { children: ReactNode }) => (
    <FirebaseProvider value={services}>
      <WizardProvider kiosk={false} pricingConfig={{ workshops: {} } as PricingConfig}>
        {children}
      </WizardProvider>
    </FirebaseProvider>
  )
  const { result } = renderHook(() => useWizardContext(), { wrapper })
  await waitFor(() => expect(result.current.persons).toHaveLength(knows))
  await waitFor(() => expect(result.current.checkoutId).toBe("visit"))
  const line = (firstName: string) =>
    result.current.persons.find((p) => p.firstName.trim() === firstName)!
  return {
    db,
    line,
    get wizard() {
      return result.current
    },
    shown: () =>
      inShort(
        result.current.persons.map((p) => ({
          name: `${p.firstName} ${p.lastName}`.trim(),
          usageType: p.usageType,
        })),
      ),
    edit: (id: string, updates: Partial<CheckoutPerson>) =>
      result.current.editPersons({ type: "UPDATE_PERSON", id, updates }),
  }
}

// Two saves at once: one of them is tried again after a pause.
configure({ asyncUtilTimeout: 8_000 })
beforeAll(setupEmulator)
afterAll(teardownEmulator)
beforeEach(async () => {
  // Testing Library sets it itself only where the test globals are on.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  toastError.mockClear()
  await clearFirestore()
  const admin = getAdminFirestore()
  const ada = admin.doc("users/ada")
  await ada.set({ firstName: "Ada", lastName: "L", permissions: {}, roles: [] })
  await checkout().set({
    userId: ada,
    status: "open",
    usageType: "regular",
    created: new Date(),
    modifiedAt: new Date(),
    modifiedBy: "ada",
    firebaseUid: "ada",
    workshopsVisited: [],
    persons: [
      { name: "Ada L", email: "ada@example.com", userType: "erwachsen", usageType: "regular", userRef: ada },
      { name: "Bo M", email: "", userType: "erwachsen", usageType: "regular" },
    ],
  })
})
afterEach(cleanup)

it("changes made on both at the same time are both kept", async () => {
  const [phone, laptop] = [await device(), await device()]
  await act(async () => {
    phone.edit(phone.line("Ada").id, { usageType: "materialbezug" })
    laptop.edit(laptop.line("Bo").id, { usageType: "ermaessigt" })
  })
  const both = ["Ada L: materialbezug", "Bo M: ermaessigt"]
  await waitFor(async () => expect(inShort(await storedPersons())).toEqual(both))
  await waitFor(() => {
    expect(phone.shown()).toEqual(both)
    expect(laptop.shown()).toEqual(both)
  })
})

it("persons added on both at the same time are both there, once", async () => {
  const [phone, laptop] = [await device(), await device()]
  const add = async (d: typeof phone, firstName: string) => {
    await act(async () => d.wizard.editPersons({ type: "ADD_PERSON" }))
    const { id } = d.wizard.persons.at(-1)!
    // The space is still there when it is saved.
    await act(async () =>
      d.edit(id, { firstName: `${firstName} `, lastName: "N", saveForLater: true }),
    )
    return id
  }
  const [cy, di] = [await add(phone, "Cy"), await add(laptop, "Di")]
  const saved = await act(() =>
    Promise.all([phone.wizard.saveRosterNow(), laptop.wizard.saveRosterNow()]),
  )
  expect(saved).toEqual([true, true])
  expect((await storedPersons()).map((p) => p.name).sort()).toEqual([
    "Ada L",
    "Bo M",
    "Cy N",
    "Di N",
  ])
  await waitFor(() => {
    expect(phone.wizard.persons).toHaveLength(4)
    expect(laptop.wizard.persons).toHaveLength(4)
  })
  // Still the card being typed in, on the device it is typed on.
  expect(phone.line("Cy")).toMatchObject({ id: cy, saveForLater: true, isPreFilled: false })
  expect(laptop.line("Di")).toMatchObject({ id: di, saveForLater: true, isPreFilled: false })
})

it("an address filled in on Check Out leaves the usage type to the other", async () => {
  const [phone, laptop] = [await device(), await device()]
  await act(async () =>
    laptop.wizard.personsDispatch({
      type: "UPDATE_PERSON",
      id: laptop.line("Ada").id,
      updates: { billingStreet: "Seestrasse 1" },
    }),
  )
  await act(async () => phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" }))
  await waitFor(() => expect(laptop.line("Ada").usageType).toBe("ermaessigt"))
  expect(laptop.line("Ada").billingStreet).toBe("Seestrasse 1")
  await act(() => laptop.wizard.persistPersons())
  const [ada] = await storedPersons()
  expect(ada).toMatchObject({
    usageType: "ermaessigt",
    billingAddress: { street: "Seestrasse 1" },
  })
})

it("a visit the machine opened: whoever goes on, its person is there once", async () => {
  await checkout().update({ persons: [] })
  const [phone, laptop] = [await device(1), await device(1)]
  await act(() =>
    Promise.all([phone.wizard.persistPersons(), laptop.wizard.persistPersons()]),
  )
  const once = ["Ada L: regular"]
  expect(inShort(await storedPersons())).toEqual(once)
  await waitFor(() => {
    expect(phone.shown()).toEqual(once)
    expect(laptop.shown()).toEqual(once)
  })
})

it("the same saved person added on both is there once", async () => {
  const [phone, laptop] = [await device(), await device()]
  const saved = { id: "s1", firstName: "Cy", lastName: "N", userType: "kind" } as const
  await act(async () => {
    phone.wizard.editPersons({ type: "ADD_SAVED_PERSON", saved })
    laptop.wizard.editPersons({ type: "ADD_SAVED_PERSON", saved })
  })
  await act(() =>
    Promise.all([phone.wizard.saveRosterNow(), laptop.wizard.saveRosterNow()]),
  )
  expect((await storedPersons()).map((p) => p.name)).toEqual(["Ada L", "Bo M", "Cy N"])
  await waitFor(() => {
    expect(phone.wizard.persons).toHaveLength(3)
    expect(laptop.wizard.persons).toHaveLength(3)
  })
})

it("nothing goes into a visit that was closed meanwhile", async () => {
  const phone = await device()
  await disableNetwork(phone.db)
  await checkout().update({ status: "closed", modifiedAt: new Date() })
  await act(async () => phone.edit(phone.line("Bo").id, { usageType: "ermaessigt" }))
  await waitFor(() => expect(toastError).toHaveBeenCalledOnce())
  expect(inShort(await storedPersons())).toEqual(["Ada L: regular", "Bo M: regular"])
  await enableNetwork(phone.db)
})
