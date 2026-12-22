// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * @fileoverview What a kiosk greeting may depend on (#872): the person's own
 * visit history, reduced to the days they were in the workshop.
 */

import type {
  DocumentReference,
  QueryDocumentSnapshot,
  Timestamp,
} from "firebase-admin/firestore";
import {
  businessDayKey,
  isWorkshopId,
  type GreetingSituation,
  type WorkshopId,
} from "@oww/shared";
import type { CheckoutStatus } from "../types/firestore_entities";

/** Below this many earlier days there is no "most visited workshop". */
const TOP_WORKSHOP_MIN_DAYS = 3;
/** Older days don't count, so the greeting follows where someone works now. */
const TOP_WORKSHOP_RECENT_DAYS = 10;

/** A checkout of the person's own account, as far as greetings care. */
export interface OwnVisit {
  status: CheckoutStatus;
  /** Null on a doc without a usable date; it then counts as no day. */
  created: Date | null;
  workshops: readonly string[];
}

/** Everything the choice of a greeting may depend on, for one tap. */
export interface GreetingContext {
  userId: string;
  firstName: string;
  /** The moment of the tap. */
  now: Date;
  /** Business day of the tap, "YYYY-MM-DD" (03:00 Europe/Zurich). */
  day: string;
  situation?: GreetingSituation;
  /** Distinct days before today on a checkout of the own account. */
  presenceDays: number;
  /** `presenceDays` + 1: which day this is, today included. */
  dayNumber: number;
  topWorkshop: WorkshopId | null;
}

/**
 * A renewal invoice's checkout: nobody was in the workshop. The ones from
 * before the `source` marker are recognised by `created` and `closedAt` being
 * the same instant: the invoicer writes both from one clock reading, while a
 * closing visit gets its `closedAt` from the server.
 */
function isRenewalInvoice(doc: QueryDocumentSnapshot): boolean {
  if (doc.get("source") === "membership-renewal") return true;
  const created = doc.get("created") as Timestamp | undefined;
  const closedAt = doc.get("closedAt") as Timestamp | undefined;
  return (
    doc.get("usageType") === "materialbezug" &&
    !!created &&
    !!closedAt &&
    created.isEqual(closedAt)
  );
}

/**
 * The visits of the account, renewal invoices left out. One query answers both "is a visit open?"
 * (where the tap lands) and the day count, so the tap pays one round trip.
 */
export async function loadOwnVisits(
  userRef: DocumentReference
): Promise<OwnVisit[]> {
  const snap = await userRef.firestore
    .collection("checkouts")
    .where("userId", "==", userRef)
    .select(
      "status",
      "created",
      "closedAt",
      "usageType",
      "source",
      "workshopsVisited"
    )
    .get();
  return snap.docs.filter((doc) => !isRenewalInvoice(doc)).map((doc) => ({
    status: doc.get("status") as CheckoutStatus,
    created: (doc.get("created") as Timestamp | null)?.toDate() ?? null,
    workshops: (doc.get("workshopsVisited") as string[] | undefined) ?? [],
  }));
}

/**
 * Days in the workshop before today (KIO-36). Every checkout of the account
 * counts whatever its usage type, because its holder is always one of the
 * persons on it; only a cancelled one doesn't.
 */
export function summarizeVisits(
  visits: readonly OwnVisit[],
  now: Date
): Pick<GreetingContext, "day" | "presenceDays" | "dayNumber" | "topWorkshop"> {
  const day = businessDayKey(now);
  const byDay = new Map<string, OwnVisit[]>();
  for (const visit of visits) {
    if (visit.status === "cancelled" || !visit.created) continue;
    const key = businessDayKey(visit.created);
    if (key >= day) continue;
    byDay.set(key, [...(byDay.get(key) ?? []), visit]);
  }
  return {
    day,
    presenceDays: byDay.size,
    dayNumber: byDay.size + 1,
    topWorkshop: topWorkshop(byDay),
  };
}

/** Most frequent workshop of the recent days, each counted once a day. */
function topWorkshop(
  byDay: ReadonlyMap<string, readonly OwnVisit[]>
): WorkshopId | null {
  if (byDay.size < TOP_WORKSHOP_MIN_DAYS) return null;
  const recentDays = [...byDay.keys()]
    .sort()
    .reverse()
    .slice(0, TOP_WORKSHOP_RECENT_DAYS);

  const seen = new Map<WorkshopId, { days: number; last: number }>();
  for (const key of recentDays) {
    const today = new Map<WorkshopId, number>();
    for (const visit of byDay.get(key) ?? []) {
      for (const id of visit.workshops) {
        // "diverses" is where things without a workshop are booked.
        if (!isWorkshopId(id) || id === "diverses") continue;
        today.set(id, Math.max(today.get(id) ?? 0, visit.created?.getTime() ?? 0));
      }
    }
    for (const [id, at] of today) {
      const s = seen.get(id) ?? { days: 0, last: 0 };
      seen.set(id, { days: s.days + 1, last: Math.max(s.last, at) });
    }
  }

  let best: WorkshopId | null = null;
  for (const [id, s] of seen) {
    const b = best === null ? null : seen.get(best)!;
    if (!b || s.days > b.days || (s.days === b.days && s.last > b.last)) {
      best = id;
    }
  }
  return best;
}
