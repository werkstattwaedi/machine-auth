// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `adminRecordStatementImport` — remembers how far the bank statements have
 * been gone through (`config/paymentImport.reconciledUntil`).
 *
 * An unpaid bill from before that date is known to be unpaid; a newer one
 * may have been paid by bank transfer without us knowing yet. Paying an open
 * bill online will only be offered for the former.
 */

import * as logger from "firebase-functions/logger";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import {
  PAID_AT_MIN_MS,
  type RecordStatementImportRequest,
  type RecordStatementImportResult,
} from "@oww/shared";

export const adminRecordStatementImportHandler = async (
  request: CallableRequest<unknown>
): Promise<RecordStatementImportResult> => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin access required");
  }
  const untilMs = (request.data as RecordStatementImportRequest | undefined)?.untilMs;
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs) || untilMs < PAID_AT_MIN_MS) {
    throw new HttpsError("invalid-argument", "untilMs must be an epoch-ms timestamp");
  }

  const db = getFirestore();
  const ref = db.doc("config/paymentImport");
  const reconciledUntilMs = await db.runTransaction(async (tx) => {
    const now = Date.now();
    const stored = (await tx.get(ref)).get("reconciledUntil") as Timestamp | undefined;
    // A statement downloaded during the day may end at midnight tonight;
    // payments still to come today are not on it.
    const until = Math.max(Math.min(untilMs, now), stored?.toMillis() ?? 0);
    tx.set(ref, {
      reconciledUntil: Timestamp.fromMillis(until),
      modifiedAt: Timestamp.fromMillis(now),
    });
    return until;
  });

  logger.info("adminRecordStatementImport", {
    adminUid: request.auth.uid,
    untilMs,
    reconciledUntilMs,
  });
  return { reconciledUntilMs };
};
