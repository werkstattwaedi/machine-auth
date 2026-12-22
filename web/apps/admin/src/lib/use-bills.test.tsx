// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { FirebaseProvider, type FirebaseServices } from "@modules/lib/firebase-context"
import { FakeFirestore } from "@modules/test/fake-firestore"
import { useBills } from "./use-bills"

let fakeDb: FakeFirestore
let failUnpaidQuery = false

interface FakeConstraint {
  kind: string
  value?: unknown
}

vi.mock("firebase/firestore", async () => {
  const actual = await vi.importActual<typeof import("firebase/firestore")>("firebase/firestore")
  const fake = await import("@modules/test/fake-firestore")
  return {
    ...actual,
    where: fake.fakeWhere,
    orderBy: fake.fakeOrderBy,
    limit: fake.fakeLimit,
    collection: (_db: unknown, path: string) => fakeDb.collection(path),
    query: (ref: { path: string }, ...constraints: FakeConstraint[]) => ({
      path: ref.path,
      constraints,
    }),
    onSnapshot: (
      target: { path: string; constraints: FakeConstraint[] },
      onNext: (snap: unknown) => void,
      onError: (err: Error) => void,
    ) => {
      if (failUnpaidQuery && target.constraints.some((c) => c.value === null)) {
        queueMicrotask(() => onError(new Error("denied")))
        return () => {}
      }
      return fakeDb.onSnapshotCollection(
        fakeDb.collection(target.path),
        target.constraints as never,
        onNext as never,
      )
    },
  }
})

vi.mock("firebase/functions", () => ({
  httpsCallable: () => () => Promise.resolve({ data: {} }),
}))

// Dates, not Timestamps: the fake cannot order those.
const day = (n: number) => new Date(Date.UTC(2026, 0, n))

function wrapper({ children }: { children: ReactNode }) {
  const services = { db: {}, functions: {}, auth: {} } as unknown as FirebaseServices
  return <FirebaseProvider value={services}>{children}</FirebaseProvider>
}

const ids = (bills: { id: string }[]) => bills.map((b) => b.id).sort()

describe("useBills", () => {
  beforeEach(() => {
    failUnpaidQuery = false
    fakeDb = new FakeFirestore()
    fakeDb.setDoc(fakeDb.doc("bills/oldUnpaid"), { created: day(1), paidAt: null })
    fakeDb.setDoc(fakeDb.doc("bills/oldPaid"), { created: day(2), paidAt: day(3) })
    fakeDb.setDoc(fakeDb.doc("bills/newPaid"), { created: day(20), paidAt: day(20) })
    fakeDb.setDoc(fakeDb.doc("bills/newUnpaid"), { created: day(21), paidAt: null })
  })

  it("keeps an unpaid bill older than the recent window, once each", async () => {
    const { result } = renderHook(() => useBills({ recent: 2 }), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(ids(result.current.data)).toEqual(["newPaid", "newUnpaid", "oldUnpaid"])
  })

  it("reports an error when the unpaid bills can't be read", async () => {
    failUnpaidQuery = true
    const { result } = renderHook(() => useBills({ recent: 2 }), { wrapper })
    await waitFor(() => expect(result.current.error).not.toBeNull())
  })

  it("loads nothing while disabled", async () => {
    const { result } = renderHook(() => useBills({ recent: 2, enabled: false }), { wrapper })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100))
    })
    expect(result.current).toEqual({ data: [], loading: false, error: null })
  })
})
