// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Sammelrechnung aggregation cron (issue #245).
 *
 * Belege — per-visit Sammelrechnung records, minted by the close when the
 * member commits the Sammelrechnung (#750) — accumulate
 * through the month. This job rolls each member's Belege from prior
 * months into a single Sammelrechnung with a Swiss
 * QR-bill PDF, then triggers the standard PDF + email path.
 *
 * Runs **daily** at 06:00 Europe/Zurich rather than once a month: the 1st
 * does the real work, the other 30 days are cheap empty-index seeks, and
 * if a 1st-of-month run crashes the 2nd picks up the misses. Self-healing
 * without a separate retry path.
 *
 * Note: aggregation is keyed on the Beleg's committed payment method, not
 * on the user's current `activeMembership`. A member who acks monthly and later
 * cancels their membership still receives their Sammelrechnung — the
 * customer-of-record commitment was the ack, not the membership status
 * at billing time.
 */

import * as logger from "firebase-functions/logger";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import {
  getFirestore,
  Timestamp,
  type DocumentReference,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { INVOICE_PAYMENT_METHOD, awaitsSammelrechnung } from "@oww/shared";
import type { BillEntity } from "./types";
import { allocateBill, allocateBillRevision, type BillWriter } from "./create_bill";
import { tryGeneratePdf, trySendEmail } from "./bill_triggers";
import { getWorkshopTimezone } from "../util/workshop_timezone";
import { fromZonedTime, toZonedTime } from "date-fns-tz";

const resendApiKey = defineSecret("RESEND_API_KEY");

// Per-run cap on Belege fetched (and per-user aggregation size, since
// each user's group is bounded by this). Designed for normal volume:
// ~50 monthly-acked members × 10 visits/month ≈ 500. Pathological cases
// where the cron has been down for months and a single user accumulated
// > 500 Belege would be split across consecutive days: the first run
// emits a partial Sammelrechnung; the next day's run aggregates the
// remainder into a second Sammelrechnung for that user/month. Not a
// correctness issue, but worth knowing during a backfill.
const BATCH_LIMIT = 500;

/**
 * Start-of-current-month in the workshop's local timezone, expressed as a
 * UTC `Date`. A Beleg with `created` strictly less than this cutoff is
 * eligible for aggregation — meaning `now`'s own month is always
 * deferred to next month's run.
 */
function startOfCurrentZurichMonth(now: Date): Date {
  const tz = getWorkshopTimezone();
  const local = toZonedTime(now, tz);
  const localMonthStart = new Date(
    local.getFullYear(),
    local.getMonth(),
    1,
    0,
    0,
    0,
    0,
  );
  return fromZonedTime(localMonthStart, tz);
}

/**
 * Fold `belege` into one Sammelrechnung inside the caller's transaction: sum
 * the amounts, union the checkouts, mint the invoice pre-acked (the member
 * acked by picking monthly on each visit) and re-point every Beleg's
 * `aggregatedIntoBillRef` at it. The caller owns the reads: `belege` must
 * already have been re-read inside `tx`.
 */
export async function aggregateBelegeIntoInvoice(
  tx: Transaction,
  db: Firestore,
  args: { userId: DocumentReference; belege: Beleg[]; billRef: DocumentReference },
): Promise<BillEntity> {
  const bill = await allocateBill(tx, db, {
    userId: args.userId,
    ...collected(args.belege),
    billRef: args.billRef,
    // Paid by its QR slip; the Belege it collects keep their method.
    paymentMethod: INVOICE_PAYMENT_METHOD,
    isSammelrechnung: true,
    preAck: { source: "auto" },
  });
  await pointAt(tx, args.belege, args.billRef);
  return bill;
}

/** The same as a revision of `previous` (ADR-0042) instead of a fresh counter number. */
export async function reviseSammelrechnung(
  tx: BillWriter,
  args: {
    previous: Beleg;
    belege: Beleg[];
    billRef: DocumentReference;
    reason: string;
    /** Replacement Belege of this commit — attached to the revision's mail. */
    correctedBillRefs: DocumentReference[];
    modifiedBy: string | null;
    now: Timestamp;
  },
): Promise<BillEntity> {
  const bill = await allocateBillRevision(tx, {
    previous: args.previous,
    userId: args.previous.bill.userId,
    ...collected(args.belege),
    billRef: args.billRef,
    paymentMethod: INVOICE_PAYMENT_METHOD,
    document: "sammelrechnung",
    ack: { time: args.now, source: "auto" },
    correctionReason: args.reason,
    correctedBillRefs: args.correctedBillRefs,
    modifiedBy: args.modifiedBy,
    now: args.now,
  });
  await pointAt(tx, args.belege, args.billRef);
  return bill;
}

function collected(belege: Beleg[]): { amount: number; checkoutRefs: DocumentReference[] } {
  const sum = belege.reduce((total, { bill }) => total + bill.amount, 0);
  return {
    // Belege amounts are cents-exact individually; the float sum is not.
    amount: Math.round(sum * 100) / 100,
    checkoutRefs: belege.flatMap(({ bill }) => bill.checkouts),
  };
}

async function pointAt(tx: BillWriter, belege: Beleg[], billRef: DocumentReference): Promise<void> {
  for (const { ref, bill } of belege) {
    // Replacement Belege minted in the same commit are created already
    // pointing at this invoice — nothing to re-point. The monthly run's
    // Belege carry null and are re-pointed here.
    if (bill.aggregatedIntoBillRef?.isEqual(billRef)) continue;
    await tx.update(ref, { aggregatedIntoBillRef: billRef });
  }
}

type Beleg = { ref: DocumentReference; bill: BillEntity };

interface MonthlyBillRunSummary {
  scannedBelege: number;
  groupedUsers: number;
  invoicesCreated: number;
  invoiceIds: string[];
  /**
   * Belege with `userId == null` that we couldn't aggregate (no user to
   * bill). Tracked separately so a non-zero value surfaces in ops logs
   * — a null-userId Beleg is data corruption and should never happen
   * via the regular ack flow. Disambiguates `scannedBelege > 0,
   * invoicesCreated === 0` cases from "transaction race lost".
   */
  skippedNullUserId: number;
}

/**
 * Core loop, exported so the integration test can invoke it directly
 * against the Firestore emulator (no scheduler runtime needed).
 */
export async function runMonthlyBillRun(
  now: Date = new Date(),
): Promise<MonthlyBillRunSummary> {
  const db = getFirestore();
  const cutoff = Timestamp.fromDate(startOfCurrentZurichMonth(now));

  // The index ordering matches firestore.indexes.json:
  //   kind ASC, aggregatedIntoBillRef ASC, created ASC
  // `kind` is the legacy queue marker, written in step with `paymentMethod`
  // (ADR-0052). Once every environment is backfilled this query moves to
  // `paymentMethod in AGGREGATED_PAYMENT_METHODS` (index already deployed).
  // Composite index is required — Firestore can't combine three filters
  // (two equality + one range) without it. Missing-index errors surface
  // in logs with a one-click create link.
  const snap = await db
    .collection("bills")
    .where("kind", "==", "beleg")
    .where("aggregatedIntoBillRef", "==", null)
    .where("created", "<", cutoff)
    .limit(BATCH_LIMIT)
    .get();

  if (snap.empty) {
    return {
      scannedBelege: 0,
      groupedUsers: 0,
      invoicesCreated: 0,
      invoiceIds: [],
      skippedNullUserId: 0,
    };
  }

  // Group Belege by userId.id. A Beleg without userId can never be
  // aggregated (we wouldn't know who to bill) — log and skip.
  const groups = new Map<string, Array<{ ref: DocumentReference; bill: BillEntity }>>();
  let skippedNullUserId = 0;
  for (const doc of snap.docs) {
    const bill = doc.data() as BillEntity;
    if (!bill.userId) {
      logger.warn(`monthlyBillRun: skipping Beleg ${doc.id} with no userId`);
      skippedNullUserId++;
      continue;
    }
    const key = bill.userId.id;
    const arr = groups.get(key) ?? [];
    arr.push({ ref: doc.ref, bill });
    groups.set(key, arr);
  }

  const invoiceIds: string[] = [];

  for (const [userKey, belege] of groups.entries()) {
    const userId = belege[0].bill.userId;
    const aggregatedRef = db.collection("bills").doc();

    try {
      await db.runTransaction(async (tx) => {
        // Re-read each Beleg INSIDE the transaction. A concurrent run
        // (overlapping cron firings, manual ops repair) could have
        // already aggregated some of them — skip those. A Beleg cancelled
        // since the query (ADR-0042) is skipped the same way.
        const fresh: Array<{ ref: DocumentReference; bill: BillEntity }> = [];
        for (const { ref } of belege) {
          const snap = await tx.get(ref);
          if (!snap.exists) continue;
          const freshBill = snap.data() as BillEntity;
          if (!awaitsSammelrechnung(freshBill)) continue;
          fresh.push({ ref, bill: freshBill });
        }

        if (fresh.length === 0) {
          // Lost the race; nothing to do.
          return;
        }

        await aggregateBelegeIntoInvoice(tx, db, {
          userId,
          belege: fresh,
          billRef: aggregatedRef,
        });
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(
        `monthlyBillRun: aggregation txn failed for user ${userKey}`,
        { error: message },
      );
      continue;
    }

    // Confirm the bill actually got written (txn may have been a no-op).
    const aggregatedDoc = await aggregatedRef.get();
    if (!aggregatedDoc.exists) continue;

    invoiceIds.push(aggregatedRef.id);

    // Generate PDF + email synchronously so the cron run is deterministic.
    // `onBillCreate` will race with us on PDF generation; the existing
    // pdfGeneratedAt lock makes both paths idempotent — whichever lands
    // first wins, the other returns early.
    try {
      await tryGeneratePdf(aggregatedRef.id);
      await trySendEmail(aggregatedRef.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(
        `monthlyBillRun: PDF/email follow-through threw for bill ${aggregatedRef.id}`,
        { error: message },
      );
    }
  }

  const summary: MonthlyBillRunSummary = {
    scannedBelege: snap.size,
    groupedUsers: groups.size,
    invoicesCreated: invoiceIds.length,
    invoiceIds,
    skippedNullUserId,
  };
  logger.info("monthlyBillRun: complete", summary);
  return summary;
}

/**
 * Scheduled trigger. Daily at 06:00 Europe/Zurich. On the 1st of each
 * month this does the heavy lifting; the other 30 days are cheap empty
 * lookups and provide crash recovery.
 */
export const monthlyBillRun = onSchedule(
  {
    schedule: "0 6 * * *",
    timeZone: "Europe/Zurich",
    memory: "512MiB",
    timeoutSeconds: 540,
    secrets: [resendApiKey],
  },
  async () => {
    await runMonthlyBillRun();
  },
);
