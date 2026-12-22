// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  mergeRoster,
  rosterSignature,
  TYPING_SAVE_DELAY_MS,
  useRosterSync,
} from "./roster-sync"
import { usePersonsState, type CheckoutPerson } from "./use-checkout-state"

let ids = 0
const person = (over: Partial<CheckoutPerson>): CheckoutPerson => ({
  id: `id${++ids}`,
  firstName: "Ada",
  lastName: "L",
  email: "",
  userType: "erwachsen",
  usageType: "regular",
  termsAccepted: true,
  isPreFilled: true,
  ...over,
})
const owner = (over: Partial<CheckoutPerson> = {}) =>
  person({ userId: "u1", email: "ada@example.com", ...over })
const guest = (firstName: string, over: Partial<CheckoutPerson> = {}) =>
  person({ firstName, ...over })

/** The one checkout, and a screen that shows it. `refused` = the server says
 * no; `held` = the answer (not the write) is still on its way. */
class Store {
  persons: CheckoutPerson[]
  open = true
  refused = false
  writes: CheckoutPerson[][] = []
  running = true
  clients: Client[] = []
  constructor(persons: CheckoutPerson[]) {
    this.persons = persons
  }
  /** As a query would: a new object each time, the lines without their ids. */
  snapshot() {
    if (!this.open) return null
    return {
      checkoutId: "co1",
      running: this.running,
      persons: this.persons.map((p) => ({ ...p, id: `stored${++ids}` })),
    }
  }
  publish() {
    for (const c of this.clients) c.show()
  }
}
class Client {
  stored
  hook
  store: Store
  constructor(store: Store) {
    this.store = store
    this.stored = store.snapshot()
    store.clients.push(this)
    this.hook = renderHook(() => {
      const { persons, dispatch } = usePersonsState()
      const sync = useRosterSync({
        persons,
        dispatch,
        isAnonymous: false,
        stored: this.stored,
        save: async (_id, saved) => {
          if (store.refused) throw new Error("refused")
          store.writes.push(saved)
          store.persons = saved
        },
      })
      return { persons, ...sync }
    })
  }
  get persons() {
    return this.hook.result.current.persons
  }
  line(name: string) {
    return this.persons.find((p) => p.firstName === name)!
  }
  show() {
    this.stored = this.store.snapshot()
    this.hook.rerender()
  }
  async edit(id: string, updates: Partial<CheckoutPerson>) {
    await act(async () =>
      this.hook.result.current.editAndSave({ type: "UPDATE_PERSON", id, updates }),
    )
  }
  async add() {
    await act(async () => this.hook.result.current.editAndSave({ type: "ADD_PERSON" }))
    return this.persons.at(-1)!.id
  }
  async remove(id: string) {
    await act(async () =>
      this.hook.result.current.editAndSave({ type: "REMOVE_PERSON", id }),
    )
  }
}
const pause = () =>
  act(() => vi.advanceTimersByTimeAsync(TYPING_SAVE_DELAY_MS))

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("a running visit", () => {
  it("stores a usage type and a removal at once, text after a pause", async () => {
    const store = new Store([owner(), guest("Bo")])
    const phone = new Client(store)
    await phone.edit(phone.line("Ada").id, { usageType: "materialbezug" })
    expect(store.persons[0].usageType).toBe("materialbezug")
    await phone.remove(phone.line("Bo").id)
    expect(store.persons).toHaveLength(1)

    const id = await phone.add()
    await phone.edit(id, { firstName: "Cy" })
    await pause()
    expect(store.writes).toHaveLength(2)
    expect(phone.hook.result.current.unsaved()).toBe(true)
    await phone.edit(id, { lastName: "M" })
    expect(store.writes).toHaveLength(2)
    await pause()
    expect(store.persons.map((p) => p.firstName)).toEqual(["Ada", "Cy"])
    expect(phone.hook.result.current.unsaved()).toBe(false)
  })

  it("an incomplete line holds up nothing else", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    await phone.add()
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    expect(store.persons.map((p) => p.usageType)).toEqual(["ermaessigt"])
    expect(phone.persons).toHaveLength(2)
  })

  it("saves the way back from a mere purchase too", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    await phone.edit(phone.line("Ada").id, { usageType: "materialbezug" })
    store.running = false
    store.publish()
    await phone.edit(phone.line("Ada").id, { usageType: "regular" })
    expect(store.persons[0].usageType).toBe("regular")
  })

  it("shows what is stored again when the write is refused", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    store.refused = true
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    store.publish()
    expect(phone.line("Ada").usageType).toBe("regular")
  })

  it("writes nothing once it is closed or cancelled", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const id = await phone.add()
    await phone.edit(id, { firstName: "Cy", lastName: "M" })
    store.open = false
    store.publish()
    await pause()
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    expect(store.writes).toEqual([])
  })
})

it("saves nothing for a visit that isn't started", async () => {
  const store = new Store([owner({ usageType: "materialbezug" })])
  store.running = false
  const kiosk = new Client(store)
  await kiosk.edit(kiosk.line("Ada").id, { usageType: "regular" })
  expect(store.writes).toEqual([])
  store.publish()
  expect(kiosk.line("Ada").usageType).toBe("regular")
})

describe("the same visit on two devices", () => {
  it("follows the other one, and doesn't answer it with a write", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const laptop = new Client(store)
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    store.publish()
    expect(laptop.line("Ada").usageType).toBe("ermaessigt")
    store.publish()
    await pause()
    expect(store.writes).toHaveLength(1)
  })

  it("a half-typed person survives, and is added to the other's change", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const laptop = new Client(store)
    const id = await laptop.add()
    await laptop.edit(id, { firstName: "Cy" })
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    store.publish()
    expect(laptop.persons.map((p) => p.firstName)).toEqual(["Ada", "Cy"])
    await laptop.edit(id, { lastName: "M" })
    await pause()
    store.publish()
    for (const c of [phone, laptop]) {
      expect(c.persons.map((p) => [p.firstName, p.usageType])).toEqual([
        ["Ada", "ermaessigt"],
        ["Cy", "regular"],
      ])
    }
  })

  it("removed there while being typed here: it goes", async () => {
    const store = new Store([owner()])
    const laptop = new Client(store)
    const id = await laptop.add()
    await laptop.edit(id, { firstName: "Cy", lastName: "M" })
    await pause()
    store.publish()
    const phone = new Client(store)
    await laptop.edit(id, { lastName: "Mo" })
    await phone.remove(phone.line("Cy").id)
    store.publish()
    await pause()
    expect(laptop.persons.map((p) => p.firstName)).toEqual(["Ada"])
    expect(store.persons).toHaveLength(1)
  })
})

it("keeps the lines apart when two share a name", () => {
  const synced = [guest("Kim"), guest("Kim", { userType: "kind" })]
  const stored = [guest("Kim", { userType: "kind", usageType: "materialbezug" })]
  const { persons } = mergeRoster(synced, synced, stored, new Set())
  expect(rosterSignature(persons)).toBe(rosterSignature(stored))
})
