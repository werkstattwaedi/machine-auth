// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  WORKSHOP_LABELS,
  awaitsSammelrechnung,
  isCollectedBeleg,
  isWorkshopId,
} from "@oww/shared"
import type { BillDoc, CheckoutDoc } from "@modules/lib/firestore-entities"

export type BillRow = BillDoc & { id: string }

export interface BillGroup {
  bill: BillRow
  /** The Belege this Sammelrechnung collected; empty for any other bill. */
  belege: BillRow[]
}

export interface GroupedBills {
  /** Belege the next monthly run will collect. */
  upcoming: BillRow[]
  /** Everything else, each Beleg under the Sammelrechnung that charged it. */
  groups: BillGroup[]
}

/**
 * Sorts a person's bills the way they are paid. A correction re-points the
 * Belege that stay at the revised Sammelrechnung and leaves the cancelled
 * ones at the old one (ADR-0042), so following the reference is enough.
 * Keeps the input order.
 */
export function groupBills(bills: readonly BillRow[]): GroupedBills {
  const upcoming: BillRow[] = []
  const groups = new Map<string, BillGroup>()
  const collected: BillRow[] = []

  for (const bill of bills) {
    if (awaitsSammelrechnung(bill)) upcoming.push(bill)
    else if (isCollectedBeleg(bill) && bill.aggregatedIntoBillRef) collected.push(bill)
    else groups.set(bill.id, { bill, belege: [] })
  }
  for (const beleg of collected) {
    const group = groups.get(beleg.aggregatedIntoBillRef!.id)
    if (group) group.belege.push(beleg)
    // Its Sammelrechnung isn't there (it should be): list it, don't lose it.
    else groups.set(beleg.id, { bill: beleg, belege: [] })
  }
  return { upcoming, groups: [...groups.values()] }
}

/** Outstanding and payable on its own — never a Beleg for the Sammelrechnung. */
export function isOpenBill(bill: BillDoc): boolean {
  return !isCollectedBeleg(bill) && !bill.paidAt && !bill.cancelledAt
}

export function workshopNames(checkout: Pick<CheckoutDoc, "workshopsVisited"> | undefined): string {
  return (checkout?.workshopsVisited ?? [])
    .map((w) => (isWorkshopId(w) ? WORKSHOP_LABELS[w] : w))
    .join(", ")
}
