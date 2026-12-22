// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  lineIdOf,
  TYPING_SAVE_DELAY_MS,
  useRosterSync,
} from "./roster-sync"
import { useState } from "react"
import { VisitClosedError } from "./visit-closed"
import {
  usePersonsState,
  type CheckoutPerson,
  type PersonsAction,
} from "./use-checkout-state"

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

/** As a checkout's document gives a line back: with the name in one piece.
 * `legacy` = written by an app that knows no line ids. */
const reread = (p: CheckoutPerson, legacy = false): CheckoutPerson => {
  const [firstName, ...rest] = `${p.firstName} ${p.lastName}`.trim().split(" ")
  const lineId = legacy ? undefined : lineIdOf(p)
  return {
    ...p,
    id: lineId ?? `stored${++ids}`,
    lineId,
    firstName,
    lastName: rest.join(" ").trim(),
    isPreFilled: true,
    saveForLater: undefined,
  }
}

/** The one checkout. `refused` = the server says no; `hold()` keeps answers
 * (not the writes) on their way until released. */
class Store {
  id = "co1"
  persons: CheckoutPerson[]
  version = 1
  open = true
  refused: Error | null = null
  writes: CheckoutPerson[][] = []
  running = true
  /** An older app wrote last. */
  legacy = false
  /** The next save arrives, but its answer doesn't. */
  loseAnswer = false
  clients: Client[] = []
  answer: Promise<void> = Promise.resolve()
  constructor(persons: CheckoutPerson[]) {
    this.persons = persons
  }
  hold() {
    let release = () => {}
    this.answer = new Promise((r) => (release = r))
    return () => act(async () => release())
  }
  /** As a query would: a new object each time. */
  snapshot() {
    if (!this.open) return null
    return {
      checkoutId: this.id,
      version: this.version,
      running: this.running,
      persons: this.persons.map((p) => reread(p, this.legacy)),
    }
  }
  async save(
    merge: (persons: CheckoutPerson[], version: number) => CheckoutPerson[] | null,
  ) {
    if (this.refused) throw this.refused
    const saved = merge(
      this.persons.map((p) => reread(p, this.legacy)),
      this.version,
    )
    if (saved) {
      this.writes.push(saved)
      this.persons = saved
      this.legacy = false
      this.version++
    }
    if (this.loseAnswer) {
      this.loseAnswer = false
      throw new Error("no answer")
    }
    await this.answer
  }
  publish() {
    for (const c of this.clients) c.show()
  }
}
class Client {
  stored
  hook
  store: Store
  constructor(store: Store, before: CheckoutPerson[] = []) {
    this.store = store
    this.stored = store.snapshot()
    store.clients.push(this)
    this.hook = renderHook(() => {
      const { persons, dispatch } = usePersonsState()
      // What the page had filled in before it knew of the checkout.
      useState(() => before.length && dispatch({ type: "REPLACE_PERSONS", persons: before }))
      const sync = useRosterSync({
        persons,
        dispatch,
        isAnonymous: false,
        stored: this.stored,
        save: (_id, merge) => store.save(merge),
      })
      return { persons, ...sync }
    })
  }
  get persons() {
    return this.hook.result.current.persons
  }
  get names() {
    return this.persons.map((p) => p.firstName)
  }
  line(name: string) {
    return this.persons.find((p) => p.firstName === name)!
  }
  show(snapshot = this.store.snapshot()) {
    this.stored = snapshot
    this.hook.rerender()
  }
  async do(action: PersonsAction) {
    await act(async () => this.hook.result.current.editAndSave(action))
  }
  edit(id: string, updates: Partial<CheckoutPerson>) {
    return this.do({ type: "UPDATE_PERSON", id, updates })
  }
  async add() {
    await this.do({ type: "ADD_PERSON" })
    return this.persons.at(-1)!.id
  }
  remove(id: string) {
    return this.do({ type: "REMOVE_PERSON", id })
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

  it("shows what is stored again when the visit is over", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    store.refused = new VisitClosedError()
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    expect(phone.line("Ada").usageType).toBe("regular")
    expect(phone.hook.result.current.unsaved()).toBe(false)
  })

  it("keeps what couldn't be saved, and saves it with the next try", async () => {
    const store = new Store([owner(), guest("Bo")])
    const phone = new Client(store)
    store.refused = new Error("offline")
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    expect(phone.line("Ada").usageType).toBe("ermaessigt")
    let done = await act(() => phone.hook.result.current.saveNow())
    expect(done).toBe(false)
    expect(phone.hook.result.current.unsaved()).toBe(true)

    store.refused = null
    done = await act(() => phone.hook.result.current.saveNow())
    expect(done).toBe(true)
    expect(store.persons[0].usageType).toBe("ermaessigt")
  })

  it("saves typing right away when asked to, except for a half person", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const id = await phone.add()
    await phone.edit(id, { firstName: "Cy" })
    expect(await act(() => phone.hook.result.current.saveNow())).toBe(false)
    await phone.edit(id, { lastName: "M" })
    expect(await act(() => phone.hook.result.current.saveNow())).toBe(true)
    expect(store.persons).toHaveLength(2)
  })

  it("one typed on while the save is on its way is saved after it", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const id = await phone.add()
    await phone.edit(id, { firstName: "Cy", lastName: "M" })
    const release = store.hold()
    await pause()
    await phone.edit(id, { lastName: "Mo" })
    await pause()
    expect(store.writes).toHaveLength(1)
    store.publish()
    expect(phone.line("Cy").lastName).toBe("Mo")
    await release()
    expect(store.persons[1].lastName).toBe("Mo")
    expect(phone.persons.map((p) => p.id)).toContain(id)
    expect(phone.persons).toHaveLength(2)
  })

  it("the only complete person removed: stored once the next one is complete", async () => {
    const store = new Store([guest("Ada")])
    const phone = new Client(store)
    const id = await phone.add()
    await phone.remove(phone.line("Ada").id)
    // The visit changes elsewhere (its usage type, say).
    store.persons = [{ ...store.persons[0], usageType: "ermaessigt" }]
    store.version++
    store.publish()
    expect(phone.persons.map((p) => p.id)).toEqual([id])
    expect(phone.hook.result.current.unsaved()).toBe(true)
    await phone.edit(id, { firstName: "Cy", lastName: "M", email: "cy@example.com" })
    await pause()
    expect(store.persons.map((p) => p.firstName)).toEqual(["Cy"])
  })

  it("doesn't take its own person for another one, spaces or not", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const id = await phone.add()
    await phone.edit(id, { firstName: "Bo ", lastName: "M", saveForLater: true })
    await pause()
    store.publish()
    await phone.edit(id, { lastName: "Mo" })
    await pause()
    store.publish()
    expect(phone.persons).toHaveLength(2)
    expect(phone.persons[1]).toMatchObject({
      id,
      firstName: "Bo ",
      lastName: "Mo",
      saveForLater: true,
      isPreFilled: false,
    })
  })

  it("a snapshot from before the save doesn't undo it", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const id = await phone.add()
    await phone.edit(id, { firstName: "Cy", lastName: "M" })
    const before = store.snapshot()
    await pause()
    phone.show(before)
    expect(phone.persons.at(-1)!.id).toBe(id)
    store.publish()
    expect(phone.persons.map((p) => p.id)).toContain(id)
    expect(phone.persons).toHaveLength(2)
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

  it("an edit on an older screen leaves the other's alone", async () => {
    const store = new Store([owner(), guest("Bo")])
    const phone = new Client(store)
    const laptop = new Client(store)
    await phone.edit(phone.line("Ada").id, { usageType: "materialbezug" })
    await phone.do({
      type: "ADD_SAVED_PERSON",
      saved: { id: "s1", firstName: "Cy", lastName: "M", userType: "kind" },
    })
    await laptop.edit(laptop.line("Bo").id, { usageType: "ermaessigt" })
    expect(store.persons.map((p) => [p.firstName, p.usageType])).toEqual([
      ["Ada", "materialbezug"],
      ["Bo", "ermaessigt"],
      ["Cy", "regular"],
    ])
    // The answer already says so; the query comes later.
    expect(laptop.names).toEqual(["Ada", "Bo", "Cy"])
    store.publish()
    expect(laptop.names).toEqual(["Ada", "Bo", "Cy"])
    expect(laptop.line("Ada").usageType).toBe("materialbezug")
  })

  it("the other's person arriving with an edit here stays", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const laptop = new Client(store)
    const id = await phone.add()
    await phone.edit(id, { firstName: "Cy", lastName: "M" })
    await pause()
    await act(async () => {
      laptop.show()
      laptop.hook.result.current.editAndSave({
        type: "UPDATE_PERSON",
        id: laptop.line("Ada").id,
        updates: { usageType: "ermaessigt" },
      })
    })
    expect(store.persons.map((p) => p.firstName)).toEqual(["Ada", "Cy"])
    expect(laptop.names).toEqual(["Ada", "Cy"])
  })

  it("an address filled in here leaves the usage type to the other", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const laptop = new Client(store)
    act(() =>
      laptop.hook.result.current.edit({
        type: "UPDATE_PERSON",
        id: laptop.line("Ada").id,
        updates: { billingStreet: "Seestrasse 1" },
      }),
    )
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    store.publish()
    expect(laptop.line("Ada")).toMatchObject({
      usageType: "ermaessigt",
      billingStreet: "Seestrasse 1",
    })
    await act(() => laptop.hook.result.current.saveNow())
    expect(store.persons[0]).toMatchObject({
      usageType: "ermaessigt",
      billingStreet: "Seestrasse 1",
    })
  })

  it("the same field on both: the later one counts", async () => {
    const store = new Store([owner()])
    const phone = new Client(store)
    const laptop = new Client(store)
    await phone.edit(phone.line("Ada").id, { usageType: "ermaessigt" })
    await laptop.edit(laptop.line("Ada").id, { usageType: "materialbezug" })
    store.publish()
    expect(store.persons[0].usageType).toBe("materialbezug")
    expect(phone.line("Ada").usageType).toBe("materialbezug")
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

describe("who is who", () => {
  const cy = { id: "s1", firstName: "Cy", lastName: "M", userType: "kind" } as const

  it("an account's own line filled in on both is there once", async () => {
    // Opened by the machine terminal: nobody is on it yet.
    const store = new Store([])
    const phone = new Client(store, [owner()])
    const laptop = new Client(store, [owner()])
    await act(() => phone.hook.result.current.save("co1", phone.persons))
    await act(() => laptop.hook.result.current.save("co1", laptop.persons))
    store.publish()
    for (const names of [phone.names, laptop.names, store.persons.map((p) => p.firstName)]) {
      expect(names).toEqual(["Ada"])
    }
  })

  it("a saved person added on both is there once", async () => {
    const store = new Store([owner()])
    const [phone, laptop] = [new Client(store), new Client(store)]
    await phone.do({ type: "ADD_SAVED_PERSON", saved: cy })
    await laptop.do({ type: "ADD_SAVED_PERSON", saved: cy })
    store.publish()
    for (const names of [phone.names, laptop.names, store.persons.map((p) => p.firstName)]) {
      expect(names).toEqual(["Ada", "Cy"])
    }
  })

  it("two typed people of one name, one on each, stay two", async () => {
    const store = new Store([owner()])
    const [phone, laptop] = [new Client(store), new Client(store)]
    for (const c of [phone, laptop]) {
      await c.edit(await c.add(), { firstName: "Kim", lastName: "M" })
    }
    await pause()
    store.publish()
    for (const names of [phone.names, laptop.names, store.persons.map((p) => p.firstName)]) {
      expect(names).toEqual(["Ada", "Kim", "Kim"])
    }
  })

  it.each(["saved", "typed"])(
    "a save that arrived without its answer adds nobody twice (%s)",
    async (kind) => {
      const store = new Store([owner()])
      const phone = new Client(store)
      store.loseAnswer = true
      if (kind === "saved") await phone.do({ type: "ADD_SAVED_PERSON", saved: cy })
      else await phone.edit(await phone.add(), { firstName: "Cy", lastName: "M" })
      await pause()
      expect(store.writes).toHaveLength(1)
      expect(phone.hook.result.current.unsaved()).toBe(true)
      await act(async () => window.dispatchEvent(new Event("online")))
      store.publish()
      expect(phone.names).toEqual(["Ada", "Cy"])
      expect(store.persons.map((p) => p.firstName)).toEqual(["Ada", "Cy"])
      expect(phone.hook.result.current.unsaved()).toBe(false)
    },
  )

  describe("one replaced elsewhere", () => {
    const replaced = async () => {
      const store = new Store([owner(), guest("Bo")])
      const [kiosk, phone] = [new Client(store), new Client(store)]
      await kiosk.remove(kiosk.line("Bo").id)
      await kiosk.edit(await kiosk.add(), { firstName: "Cy", lastName: "M" })
      await pause()
      return { store, phone }
    }
    const after = ({ store, phone }: Awaited<ReturnType<typeof replaced>>) => {
      store.publish()
      expect(store.persons.map((p) => [p.firstName, p.usageType])).toEqual([
        ["Ada", "regular"],
        ["Cy", "regular"],
      ])
      expect(phone.names).toEqual(["Ada", "Cy"])
    }

    it("changed here: the new one is left alone", async () => {
      const both = await replaced()
      await both.phone.edit(both.phone.line("Bo").id, { usageType: "materialbezug" })
      after(both)
    })
    it("removed here: the new one stays", async () => {
      const both = await replaced()
      await both.phone.remove(both.phone.line("Bo").id)
      after(both)
    })
  })

  it("of two with one name, the edit stays with its own", async () => {
    const [first, second] = [guest("Kim"), guest("Kim")]
    const store = new Store([owner(), first, second])
    const [phone, laptop] = [new Client(store), new Client(store)]
    const release = store.hold()
    await phone.remove(first.id)
    await laptop.edit(second.id, { usageType: "ermaessigt" })
    await release()
    store.publish()
    for (const list of [phone.persons, laptop.persons, store.persons]) {
      expect(list.map((p) => [lineIdOf(p), p.usageType]).slice(1)).toEqual([
        [second.id, "ermaessigt"],
      ])
    }
  })

  it("removed there while edited here: it goes", async () => {
    const store = new Store([owner(), guest("Bo")])
    const [phone, laptop] = [new Client(store), new Client(store)]
    await phone.remove(phone.line("Bo").id)
    await laptop.edit(laptop.line("Bo").id, { usageType: "ermaessigt" })
    expect(store.persons.map((p) => p.firstName)).toEqual(["Ada"])
    expect(laptop.names).toEqual(["Ada"])
  })

  it("an older app beside it drops the ids: nobody doubles or disappears", async () => {
    const store = new Store([owner(), guest("Kim"), guest("Kim")])
    const phone = new Client(store)
    const id = phone.persons[2].id
    store.persons = store.persons.map((p, i) => (i ? p : { ...p, usageType: "ermaessigt" }))
    store.legacy = true
    store.version++
    store.publish()
    expect(phone.persons[2].id).toBe(id)
    await phone.edit(id, { usageType: "materialbezug" })
    store.publish()
    expect(store.persons.map((p) => p.usageType)).toEqual([
      "ermaessigt",
      "regular",
      "materialbezug",
    ])
    expect(lineIdOf(store.persons[2])).toBe(id)
    expect(phone.persons).toHaveLength(3)
  })

  it("the next visit, started elsewhere with fewer people, isn't this screen's", async () => {
    const store = new Store([owner(), guest("Bo")])
    const [phone, laptop] = [new Client(store), new Client(store)]
    store.open = false
    store.publish()
    await phone.remove(phone.line("Bo").id)
    store.id = "co2"
    store.persons = phone.persons
    store.open = true
    store.publish()
    expect(laptop.names).toEqual(["Ada"])
  })

  it("an edit made while the visit is being created is kept", async () => {
    const cards = [owner(), guest("Bo", { isPreFilled: false, saveForLater: true })]
    const store = new Store(cards)
    store.open = false
    const phone = new Client(store, cards)
    await phone.edit(phone.line("Bo").id, { usageType: "ermaessigt" })
    store.open = true
    store.publish()
    await pause()
    expect(store.persons[1].usageType).toBe("ermaessigt")
    expect(phone.persons[1]).toMatchObject({ id: cards[1].id, saveForLater: true })
  })
})
