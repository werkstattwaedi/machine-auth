// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useMemo } from "react"
import { limit, orderBy, Timestamp, where } from "firebase/firestore"
import { useCollection } from "@modules/lib/firestore"
import { useDb } from "@modules/lib/firebase-context"
import type { BillDoc } from "@modules/lib/firestore-entities"
import { billsCollection } from "@modules/lib/firestore-helpers"

type Bill = BillDoc & { id: string }

/**
 * The newest `recent` bills plus every bill not booked as paid. A window by
 * count alone loses exactly the bills that matter: 300 bills are about three
 * weeks, so one left the list before it could become overdue (#886, #887).
 *
 * `paidSinceMs` also loads all bills paid since then, for a total over that
 * period. Every bill is minted with `paidAt` (null until paid), so the
 * equality query misses none. It also returns the Belege for the
 * Sammelrechnung and cancelled bills, which stay null forever; don't bound it
 * by age to save those reads, that would hide old unpaid bills again.
 */
export function useBills({
  recent,
  paidSinceMs,
  enabled = true,
}: {
  recent: number
  paidSinceMs?: number
  enabled?: boolean
}): { data: Bill[]; loading: boolean; error: Error | null } {
  const db = useDb()
  const bills = enabled ? billsCollection(db) : null
  const newest = useCollection(bills, orderBy("created", "desc"), limit(recent))
  const unpaid = useCollection(bills, where("paidAt", "==", null))
  const paidSince = useCollection(
    paidSinceMs === undefined ? null : bills,
    where("paidAt", ">=", Timestamp.fromMillis(paidSinceMs ?? 0)),
  )

  const data = useMemo(
    () => [
      ...new Map(
        [...newest.data, ...unpaid.data, ...paidSince.data].map((b) => [b.id, b]),
      ).values(),
    ],
    [newest.data, unpaid.data, paidSince.data],
  )
  const parts = [newest, unpaid, paidSince]
  return {
    data,
    loading: parts.some((p) => p.loading),
    error: parts.find((p) => p.error)?.error ?? null,
  }
}
