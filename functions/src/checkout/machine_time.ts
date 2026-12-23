// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Putting machine time on a person's open visit, inside a transaction. Two
 * paths do it: the usage upload, and the settlement of a payment for the
 * sessions that arrived after the visit was priced.
 */

import {
  Timestamp,
  FieldValue,
  type DocumentReference,
  type QueryDocumentSnapshot,
  type Transaction,
} from "firebase-admin/firestore";
import {
  deriveVisitUsageType,
  machineUsageBlocked,
  personUsageType,
  type UsageType,
} from "@oww/shared";
import type {
  CheckoutEntity,
  CheckoutItemEntity,
  CheckoutPersonEntity,
} from "../types/firestore_entities";

/**
 * Machine sessions linked to the checkout, whether or not their row still
 * exists: the rules let the owner delete a machine row, and the time on it
 * was used all the same. Covers every item path under the checkout.
 */
export function sessionsOfVisit(checkoutRef: DocumentReference) {
  return checkoutRef.firestore
    .collection("usage_machine")
    .where("checkoutItemRef", ">", checkoutRef)
    .where("checkoutItemRef", "<", checkoutRef.collection("items").doc("\uf8ff"));
}

/** The sessions' billable time in hours, to 2 decimal places. */
export function billableHours(sessions: readonly QueryDocumentSnapshot[]): number {
  let hours = 0;
  for (const session of sessions) {
    const data = session.data();
    // Prefer the frozen billableSeconds (in-use time for activity-tracked
    // machines). Legacy docs predate the field → fall back to wall-clock.
    const seconds =
      typeof data.billableSeconds === "number"
        ? data.billableSeconds
        : ((data.endTime as Timestamp).toMillis() - (data.startTime as Timestamp).toMillis()) /
          1000;
    hours += seconds / (60 * 60);
  }
  return Math.round(hours * 100) / 100;
}

type OwnerSwitch = ReturnType<typeof ownerSwitchForMachineTime>;

/**
 * Opens the visit, or marks the open one as changed. Returns the switch off
 * Begleitung the machine time caused on an existing visit, if any.
 */
export function openVisitForMachineTime(
  tx: Transaction,
  args: {
    checkoutRef: DocumentReference;
    /** The open visit, or null to open one. */
    existing: CheckoutEntity | null;
    userRef: DocumentReference;
    ownerUsageType: UsageType;
    workshops: string[];
    /** Decides the business day, and with it the same-day fee (CHK-37). */
    openedAt: Timestamp;
  },
): OwnerSwitch {
  const now = Timestamp.now();
  if (!args.existing) {
    tx.set(args.checkoutRef, {
      userId: args.userRef,
      status: "open",
      usageType: args.ownerUsageType,
      created: args.openedAt,
      workshopsVisited: args.workshops,
      persons: [],
      modifiedBy: null,
      modifiedAt: now,
    });
    return null;
  }
  const ownerSwitch = ownerSwitchForMachineTime(args.existing, args.ownerUsageType);
  // Written even when neither field changes: it makes the new time a
  // change of the checkout itself, so a concurrent cancellation or close
  // conflicts on the document and not only on its items.
  tx.update(args.checkoutRef, {
    workshopsVisited: FieldValue.arrayUnion(...args.workshops),
    ...(ownerSwitch ?? {}),
    modifiedAt: now,
  });
  return ownerSwitch;
}

/** Adds the time to the visit's row for this machine and links the sessions. */
export function addMachineTime(
  tx: Transaction,
  args: {
    checkoutRef: DocumentReference;
    /** The visit's row with the same catalog entry, or null to add one. */
    existingRow: QueryDocumentSnapshot | null;
    row: Pick<
      CheckoutItemEntity,
      "workshop" | "description" | "catalogId" | "variantId" | "pricingModel" | "unitPrice"
    >;
    hours: number;
    sessions: readonly QueryDocumentSnapshot[];
  },
): { itemId: string; totalPrice: number } {
  const { existingRow, row, hours } = args;
  const itemRef = existingRow?.ref ?? args.checkoutRef.collection("items").doc();
  const totalPrice = Math.round(hours * row.unitPrice * 100) / 100;
  if (existingRow) {
    // Add previously linked hours to the new ones.
    const combined = Math.round(((existingRow.data().quantity ?? 0) + hours) * 100) / 100;
    tx.update(itemRef, {
      quantity: combined,
      totalPrice: Math.round(combined * row.unitPrice * 100) / 100,
    });
  } else {
    tx.set(itemRef, {
      ...row,
      origin: "nfc",
      // NFC usage is always machine usage (issue #105).
      type: "machine",
      created: Timestamp.now(),
      quantity: hours,
      totalPrice,
    });
  }
  for (const session of args.sessions) tx.update(session.ref, { checkoutItemRef: itemRef });
  return { itemId: itemRef.id, totalPrice };
}

/**
 * Machine time on a visit where nobody else works in the workshop means the
 * owner did (CHK-40, ADR-0050): when every person is on Begleitung / nur
 * Materialbezug, the owner line moves to `ownerUsageType` — Reguläre
 * Nutzung, for a volunteer Freiwilligengruppe (ADR-0053) — and the stored
 * visit type follows (which also ends a purchase-only checkout, CHK-9). With
 * anyone on another type the owner keeps Begleitung — a parent whose badge
 * runs the machines for their kid (#799); machine time is billed in full
 * either way, since that person makes the visit regular. Owner-only types
 * (volunteering/intern) and other persons stay as they are. Returns the
 * update, or null when nothing changes. Persons without their own type
 * (pre-#605) get the one they read as today, so moving the checkout's type
 * doesn't silently move theirs. Pure.
 */
export function ownerSwitchForMachineTime(
  checkout: Pick<CheckoutEntity, "userId" | "persons" | "usageType">,
  ownerUsageType: UsageType = "regular",
): { persons: CheckoutPersonEntity[]; usageType: UsageType } | null {
  const ownerId = checkout.userId?.id ?? null;
  if (!ownerId) return null;
  const fallback = (checkout.usageType ?? "regular") as UsageType;
  const persons = checkout.persons ?? [];
  const isOwner = (p: CheckoutPersonEntity) => p.userRef?.id === ownerId;
  const owner = persons.find(isOwner);
  if (!owner || !machineUsageBlocked(persons, true, fallback)) return null;

  const next = persons.map((p) => ({
    ...p,
    usageType: isOwner(p) ? ownerUsageType : personUsageType(p, fallback),
  }));
  const usageType = deriveVisitUsageType(
    next.map((p) => ({ usageType: p.usageType, isOwner: isOwner(p) })),
  );
  return { persons: next, usageType };
}
