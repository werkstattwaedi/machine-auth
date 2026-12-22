// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `adminRecordStatementImport` — remembers up to when the bank statements
 * have been gone through (`config/paymentImport.reconciledUntil`).
 *
 * A newer unpaid bill may have been paid by bank transfer without us knowing
 * yet; paying an open bill online will only be offered for older ones. So the
 * date must not run ahead: it stops at a statement nobody imported. It says
 * nothing about payments left for booking by hand (no readable reference, or
 * on a cancelled bill) — the import page lists those.
 */

import * as logger from "firebase-functions/logger";
import { defineString } from "firebase-functions/params";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import {
  PAID_AT_MIN_MS,
  type RecordStatementImportRequest,
  type RecordStatementImportResult,
  type StatementPeriod,
} from "@oww/shared";

const paymentIban = defineString("PAYMENT_IBAN");

/**
 * How far apart two consecutive statements may be: banks end a day at
 * 23:59:59 or name its 00:00. A whole missing day is always more.
 */
const MAX_SEAM_MS = 24 * 60 * 60 * 1000;

/**
 * Extends `coveredUntil` over the statements that follow it without a gap.
 * With nothing recorded yet the first statement is where we start.
 */
export function extendCoverage(
  coveredUntil: number | null,
  periods: readonly Pick<StatementPeriod, "fromMs" | "untilMs">[]
): { until: number | null; gap: boolean } {
  let until = coveredUntil;
  for (const p of [...periods].sort((a, b) => a.fromMs - b.fromMs)) {
    if (until !== null && p.fromMs - until > MAX_SEAM_MS) return { until, gap: true };
    until = Math.max(until ?? p.untilMs, p.untilMs);
  }
  return { until, gap: false };
}

function parsePeriods(data: unknown): StatementPeriod[] {
  const periods = (data as RecordStatementImportRequest | undefined)?.periods;
  if (!Array.isArray(periods) || periods.length === 0 || periods.length > 1000) {
    throw new HttpsError("invalid-argument", "periods[] is required");
  }
  for (const p of periods) {
    if (
      !Number.isFinite(p?.fromMs) ||
      !Number.isFinite(p.untilMs) ||
      p.fromMs < PAID_AT_MIN_MS ||
      p.untilMs < p.fromMs
    ) {
      throw new HttpsError("invalid-argument", "periods[] need a valid fromMs and untilMs");
    }
  }
  return periods;
}

const compactIban = (iban: unknown): string => String(iban ?? "").replace(/\s/g, "").toUpperCase();

export const adminRecordStatementImportHandler = async (
  request: CallableRequest<unknown>
): Promise<RecordStatementImportResult> => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin access required");
  }
  const ours = compactIban(paymentIban.value());
  const now = Date.now();
  const periods = parsePeriods(request.data)
    .filter((p) => compactIban(p.iban) === ours && p.fromMs <= now)
    .map((p) => ({ ...p, untilMs: Math.min(p.untilMs, now) }));

  const db = getFirestore();
  const ref = db.doc("config/paymentImport");
  const result = await db.runTransaction<RecordStatementImportResult>(async (tx) => {
    const stored = (await tx.get(ref)).get("reconciledUntil") as Timestamp | undefined;
    const before = stored?.toMillis() ?? null;
    if (periods.length === 0) return { outcome: "other-account", reconciledUntilMs: before };
    const { until, gap } = extendCoverage(before, periods);
    if (until !== null && until !== before) {
      tx.set(ref, {
        reconciledUntil: Timestamp.fromMillis(until),
        modifiedAt: Timestamp.fromMillis(now),
      });
    }
    return { outcome: gap ? "gap" : "recorded", reconciledUntilMs: until };
  });

  logger.info("adminRecordStatementImport", { adminUid: request.auth.uid, ...result });
  return result;
};
