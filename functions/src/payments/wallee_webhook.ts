// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Wallee entry points (ADR-0051, ADR-0056): the webhook that settles a
 * terminal or online payment within a second, the nightly reconcile that
 * catches whatever a lost delivery missed, and the hourly alert on
 * approvals Wallee never confirmed (#812).
 *
 * The first two only *read* Wallee and hand the transaction to the
 * settlement its reference names; neither trusts a webhook body beyond its
 * ids.
 */

import * as logger from "firebase-functions/logger";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { parseWebPaymentReference } from "@oww/shared";
import {
  WALLEE_TRANSACTION_ENTITY_ID,
  WalleeKeyUnavailableError,
  parseWebhookPayload,
  walleeApi,
  walleeAuthKey,
  walleeConfig,
  walleeListenerName,
  type WalleeConfig,
  type WalleeTransaction,
} from "./wallee";
import type {
  PaymentChannel,
  SettleOutcome,
  SettleSource,
} from "../invoice/attempt_settlement";
import { alertUnconfirmedApprovals, settleTransaction } from "../invoice/terminal_payment";
import { settleStoredWebAttempts, settleWebTransaction } from "../invoice/web_settlement";

/** How far back the reconcile looks (days); settled ones are no-ops. */
const RECONCILE_WINDOW_DAYS = 3;

/** Wallee's deliveries are ~250 bytes; anything far larger is not one. */
const MAX_BODY_BYTES = 16 * 1024;

/**
 * Settles a transaction read from Wallee through the integration its
 * reference belongs to; the two formats never overlap. Anything that isn't
 * an online payment of ours is the terminal's to judge.
 */
function settleByReference(
  transaction: WalleeTransaction,
  source: SettleSource,
  config: WalleeConfig,
): Promise<SettleOutcome> {
  return parseWebPaymentReference(transaction.merchantReference)
    ? settleWebTransaction(transaction, source, config)
    : settleTransaction(transaction, source, config);
}

export interface WebhookRequest {
  method: string;
  rawBody: Buffer | undefined;
  signature: string | undefined;
}

export interface WebhookReply {
  status: number;
  body: string;
}

/**
 * The webhook's logic without the HTTP framework, for tests. 200 tells
 * Wallee the delivery is done (also for what we deliberately ignore); 5xx
 * makes it retry. Wallee deactivates a listener that keeps failing, so
 * only transient errors may answer 5xx.
 */
export async function handleWalleeWebhook(req: WebhookRequest): Promise<WebhookReply> {
  if (req.method !== "POST") return { status: 405, body: "method not allowed" };
  const config = walleeConfig();
  // Not set up in this environment: acknowledge, so Wallee doesn't
  // deactivate a listener someone registered early.
  if (!config) return { status: 200, body: "not configured" };

  const raw = req.rawBody;
  if (!raw || raw.length === 0 || raw.length > MAX_BODY_BYTES) {
    return { status: 400, body: "bad request" };
  }
  const rawBody = raw.toString("utf8");

  let valid = false;
  try {
    const api = await walleeApi();
    valid = !!req.signature && (await api.isSignatureValid(req.signature, rawBody));
  } catch (err) {
    // The SDK fetches the signing key from Wallee; failing to reach it (or
    // to load the SDK) is transient, not proof of forgery. An unknown key is
    // only a warning: anyone can name one.
    const level = err instanceof WalleeKeyUnavailableError ? "warn" : "error";
    logger[level]("wallee_webhook_key_fetch_failed", {
      event: "wallee_webhook_key_fetch_failed",
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 503, body: "retry" };
  }
  if (!valid) {
    logger.warn("wallee_webhook_bad_signature", {
      event: "wallee_webhook_bad_signature",
      bytes: raw.length,
    });
    return { status: 401, body: "invalid signature" };
  }

  const payload = parseWebhookPayload(rawBody);
  if (
    !payload ||
    payload.spaceId !== config.spaceId ||
    payload.listenerEntityId !== WALLEE_TRANSACTION_ENTITY_ID
  ) {
    return { status: 200, body: "ignored" };
  }

  let outcome: SettleOutcome;
  try {
    const transaction = await (await walleeApi()).getTransaction(payload.entityId);
    outcome = await settleByReference(transaction, "webhook", config);
  } catch (err) {
    logger.error("wallee_webhook_settle_failed", {
      event: "wallee_webhook_settle_failed",
      transactionId: payload.entityId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 500, body: "retry" };
  }
  return { status: 200, body: outcome };
}

/**
 * `handleWalleeWebhook` that never rejects: an unexpected error still
 * answers (500, so Wallee retries) and leaves a log event to alert on.
 */
export async function handleWalleeWebhookSafely(req: WebhookRequest): Promise<WebhookReply> {
  try {
    return await handleWalleeWebhook(req);
  } catch (err) {
    logger.error("wallee_webhook_failed", {
      event: "wallee_webhook_failed",
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 500, body: "retry" };
  }
}

export const walleeWebhook = onRequest(
  {
    // Wallee calls it unauthenticated; the ECDSA signature is the gate.
    invoker: "public",
    secrets: [walleeAuthKey],
    // A handful of deliveries per payment.
    maxInstances: 5,
    memory: "512MiB",
  },
  async (req, res) => {
    const reply = await handleWalleeWebhookSafely({
      method: req.method,
      rawBody: (req as unknown as { rawBody?: Buffer }).rawBody,
      signature: req.get("x-signature") ?? undefined,
    });
    res.status(reply.status).type("text/plain").send(reply.body);
  },
);

/**
 * What one integration's search finds; null when it failed, which must not
 * keep the other's payments from settling.
 */
async function searchPaid(
  channel: PaymentChannel,
  search: () => Promise<WalleeTransaction[]>,
): Promise<WalleeTransaction[] | null> {
  try {
    return await search();
  } catch (err) {
    const event = `${channel}_reconcile_search_failed`;
    logger.error(event, { event, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

export interface ReconcileReport {
  checked: number;
  /** Of the transactions Wallee's search found. */
  outcomes: Partial<Record<SettleOutcome, number>>;
  /** Visits and bills settled only by their attempts' stored ids. */
  fromStoredAttempts: number;
  listenerActive: boolean | null;
}

/**
 * Settles every paid transaction of the last few days, terminal and online,
 * that a lost webhook left behind, and checks that this project's listener
 * is still active. Exported for tests.
 */
export async function runReconcileTerminalPayments(
  now: Date = new Date(),
): Promise<ReconcileReport | null> {
  const config = walleeConfig();
  if (!config) return null;
  const api = await walleeApi();
  const since = new Date(now.getTime() - RECONCILE_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const outcomes: Partial<Record<SettleOutcome, number>> = {};
  // Online payment works without a terminal; then there is nothing to find.
  const atTerminal = config.terminalId
    ? await searchPaid("terminal", () => api.searchPaidTerminalTransactions(since))
    : [];
  const online = await searchPaid("web", () => api.searchPaidWebTransactions(since));
  const transactions = [...(atTerminal ?? []), ...(online ?? [])];
  for (const transaction of transactions) {
    // One bad transaction must not stop the others.
    try {
      const outcome = await settleByReference(transaction, "reconcile", config);
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      if (outcome === "settled") {
        // Its webhook never got through: worth knowing why.
        const event = parseWebPaymentReference(transaction.merchantReference)
          ? "web_payment_reconciled"
          : "terminal_payment_reconciled";
        logger.warn(event, {
          event,
          transactionId: transaction.id,
          reference: transaction.merchantReference,
        });
      }
    } catch (err) {
      logger.error("terminal_reconcile_failed", {
        event: "terminal_reconcile_failed",
        transactionId: transaction.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const fromStoredAttempts = await settleStoredWebAttempts(now);

  // Wallee deactivates a listener whose deliveries keep failing; then only
  // this job would settle payments, a night late.
  let listenerActive: boolean | null = null;
  try {
    const projectId = process.env.GCLOUD_PROJECT ?? "";
    const ours = (await api.listWebhookListeners()).filter(
      (l) => l.name === walleeListenerName(projectId),
    );
    listenerActive = ours.some((l) => l.state === "ACTIVE");
    if (!listenerActive) {
      logger.error("wallee_webhook_inactive", {
        event: "wallee_webhook_inactive",
        listeners: ours.map((l) => ({ id: l.id, state: l.state })),
      });
    }
  } catch (err) {
    logger.error("wallee_listener_check_failed", {
      event: "wallee_listener_check_failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  logger.info("terminal_reconcile_done", {
    event: "terminal_reconcile_done",
    checked: transactions.length,
    outcomes,
    fromStoredAttempts,
  });
  // Online payments were also asked for by their stored ids; the terminal's
  // have only the search, so without it the run has failed.
  if (!atTerminal) throw new Error("the search for terminal payments failed");
  return { checked: transactions.length, outcomes, fromStoredAttempts, listenerActive };
}

export const reconcileTerminalPayments = onSchedule(
  {
    // Before the 05:00 stats export, after the terminal's 02:08 closing.
    schedule: "30 4 * * *",
    timeZone: "Europe/Zurich",
    timeoutSeconds: 300,
    secrets: [walleeAuthKey],
  },
  async () => {
    await runReconcileTerminalPayments();
  },
);

export const alertUnconfirmedTerminalPayments = onSchedule(
  {
    // Hourly: an approval whose money never came (the terminal detached from
    // the space, #812; an online payment not captured) should reach the team
    // the same day, not the next night.
    schedule: "15 * * * *",
    timeZone: "Europe/Zurich",
    timeoutSeconds: 60,
  },
  async () => {
    // Without Wallee nothing can be awaiting: skip the read.
    if (!walleeConfig()) return;
    await alertUnconfirmedApprovals();
  },
);
