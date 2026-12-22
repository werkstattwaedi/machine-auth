// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Who may touch the kiosk greetings (#872): the admin editor reads them, no
 * client writes them — not even an admin, whose changes go through the
 * catalogCall methods that validate them — and a kiosk session gets its
 * greeting with the tap instead of reading.
 *
 * Run with: npm run test:web:integration (from repo root)
 */

import { describe, it, beforeAll, afterAll, beforeEach } from "vitest"
import {
  setupEmulator,
  clearFirestore,
  teardownEmulator,
  getTestEnvironment,
  getAdminFirestore,
} from "./emulator-helper"
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  type Firestore,
} from "firebase/firestore"
import { assertSucceeds, assertFails } from "@firebase/rules-unit-testing"

const DOCS: [string, string][] = [
  ["greeting_rules", "r1"],
  ["greeting_illustrations", "p1"],
  ["config", "greetings"],
  ["config", "greetingsVersion"],
  ["config", "greetingWeather"],
]

function dbs(): Record<string, Firestore> {
  const env = getTestEnvironment()
  const kiosk = { actsAs: "alice", tagCheckout: true }
  const clients = {
    anonymous: env.unauthenticatedContext(),
    member: env.authenticatedContext("alice"),
    "badge session": env.authenticatedContext("tag:alice:s1", kiosk),
    "elevated kiosk session": env.authenticatedContext("tag:alice:s1", {
      ...kiosk,
      elevatedUntil: Date.now() + 15 * 60_000,
    }),
  }
  return Object.fromEntries(
    Object.entries(clients).map(([name, context]) => [
      name,
      context.firestore() as unknown as Firestore,
    ]),
  )
}

function adminDb(): Firestore {
  return getTestEnvironment()
    .authenticatedContext("admin", { admin: true })
    .firestore() as unknown as Firestore
}

beforeAll(async () => {
  await setupEmulator()
})

beforeEach(async () => {
  await clearFirestore()
  for (const [name, id] of DOCS) {
    await getAdminFirestore().collection(name).doc(id).set({ name: "x" })
  }
  await getAdminFirestore().doc("config/pricing").set({ labels: {} })
})

afterAll(async () => {
  await teardownEmulator()
})

describe("kiosk greetings", () => {
  it.each(["anonymous", "member", "badge session", "elevated kiosk session"])(
    "%s reads and writes nothing",
    async (who) => {
      const db = dbs()[who]
      for (const [name, id] of DOCS) {
        await assertFails(getDoc(doc(db, name, id)))
        await assertFails(setDoc(doc(db, name, id), { name: "y" }))
        await assertFails(deleteDoc(doc(db, name, id)))
      }
      await assertFails(getDocs(collection(db, "greeting_rules")))
      await assertFails(getDocs(collection(db, "greeting_illustrations")))
    },
  )

  it("an admin reads everything, and writes only through the callables", async () => {
    const db = adminDb()
    for (const [name, id] of DOCS) {
      await assertSucceeds(getDoc(doc(db, name, id)))
      await assertFails(updateDoc(doc(db, name, id), { name: "y" }))
      await assertFails(deleteDoc(doc(db, name, id)))
    }
    await assertFails(setDoc(doc(db, "greeting_rules", "r2"), { name: "y" }))
    await assertFails(setDoc(doc(db, "greeting_illustrations", "p2"), { name: "y" }))
    await assertSucceeds(getDocs(collection(db, "greeting_rules")))
    await assertSucceeds(getDocs(collection(db, "greeting_illustrations")))
  })

  it("the statement date is readable, and written only through its callable", async () => {
    await getAdminFirestore().doc("config/paymentImport").set({ reconciledUntil: new Date() })
    await assertSucceeds(getDoc(doc(dbs().member, "config", "paymentImport")))
    for (const db of [dbs().member, adminDb()]) {
      await assertFails(setDoc(doc(db, "config", "paymentImport"), { reconciledUntil: null }))
      await assertFails(deleteDoc(doc(db, "config", "paymentImport")))
    }
  })

  it("leaves the other config docs as they were", async () => {
    await assertSucceeds(getDoc(doc(dbs().anonymous, "config", "pricing")))
    await assertFails(setDoc(doc(dbs().member, "config", "pricing"), {}))
    await assertSucceeds(updateDoc(doc(adminDb(), "config", "pricing"), { labels: {} }))
  })
})
