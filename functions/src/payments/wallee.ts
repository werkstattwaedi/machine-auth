// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Wallee integration: the payment terminal at the kiosk ("wallee_terminal",
 * ADR-0051) and Wallee's payment page on a person's own device
 * ("wallee_web", ADR-0056).
 *
 * The Wallee backend is the source of truth for both: the terminal's own
 * result and the return from the payment page prove nothing. The settlement
 * re-reads a transaction here before it books anything. Terminal
 * transactions come into being at the terminal; online ones we create.
 *
 * The official `wallee` SDK is ~15 MB and loads every service on
 * `require`, so it is imported lazily inside the Wallee code paths — other
 * functions sharing an instance don't pay its load time on a cold start.
 * Tests replace the whole API with `setWalleeApiForTest`.
 */

import * as logger from "firebase-functions/logger";
import { defineSecret, defineString } from "firebase-functions/params";
import { parseWebPaymentReference, type TerminalReferenceEnv } from "@oww/shared";
import type { TransactionCreate } from "wallee";
import { firestoreFakeWallee, isWalleeFakeActive } from "./wallee_fake";

/** Application user's authentication key (base64), per project. */
export const walleeAuthKey = defineSecret("WALLEE_AUTH_KEY");

// Staging and prod may share them (one A35). An empty space or user switches
// the whole integration off, an empty terminal only the terminal.
const walleeSpaceId = defineString("WALLEE_SPACE_ID", { default: "" });
const walleeUserId = defineString("WALLEE_USER_ID", { default: "" });
/**
 * The Wallee *backend* terminal id (`Transaction.terminal.id`), not the
 * EP2 terminal id the terminal reports over LTI.
 */
const walleeTerminalId = defineString("WALLEE_TERMINAL_ID", { default: "" });
/** "P" or "S": this environment's letter in payment references. */
const walleeReferencePrefix = defineString("WALLEE_REFERENCE_PREFIX", { default: "" });

/** Webhook listener entity id of `Transaction` in Wallee's API. */
export const WALLEE_TRANSACTION_ENTITY_ID = 1472041829003;

/**
 * States in which an approved terminal payment counts as paid. It lands in
 * AUTHORIZED within a second of the tap and moves on to COMPLETED/FULFILL
 * at the terminal's daily closing (02:08) — both later states mean the
 * same money (spike, 2026-10-17).
 */
export const WALLEE_PAID_STATES: ReadonlySet<string> = new Set([
  "AUTHORIZED",
  "COMPLETED",
  "FULFILL",
]);

/**
 * States in which an online payment counts as paid: the money is captured.
 * AUTHORIZED isn't enough here, unlike at the terminal — we ask for
 * immediate completion, so it usually lasts seconds (135 s were seen), and
 * until then Wallee may still void it.
 */
export const WALLEE_WEB_PAID_STATES: ReadonlySet<string> = new Set(["COMPLETED", "FULFILL"]);

/** Final states without money: a new attempt needs a new transaction. */
export const WALLEE_UNPAID_FINAL_STATES: ReadonlySet<string> = new Set([
  "FAILED",
  "VOIDED",
  "DECLINE",
]);

/** The fields of a Wallee transaction the settlement reads. */
export interface WalleeTransaction {
  id: number;
  state: string;
  /** CHF, as a decimal (3 = CHF 3.00). */
  authorizationAmount: number | null;
  currency: string | null;
  authorizedOn: Date | null;
  merchantReference: string | null;
  userInterfaceType: string | null;
  terminalId: number | null;
  /**
   * "PRODUCTION" or "TEST" (simulated money); null until authorized.
   * Wallee's `environment` field says LIVE for simulated payments too, so
   * it is left out on purpose.
   */
  authorizationEnvironment: string | null;
  /** What the person paid with ("Visa", "Mastercard", "TWINT"), if Wallee says. */
  paymentBrand: string | null;
}

/** An online payment to create on Wallee's side. */
export interface NewWebTransaction {
  /** `formatWebPaymentReference`; its letter decides test or real money. */
  reference: string;
  /** CHF. */
  amount: number;
  /** The one line shown on the payment page: no name, no list of purchases. */
  lineItemName: string;
  /** Absolute address for success and failure alike; the page asks us. */
  returnUrl: string;
}

export interface WalleeListener {
  id: number;
  name: string | null;
  state: string | null;
}

/** The part of the Wallee API we use; tests swap in a fake. */
export interface WalleeApi {
  getTransaction(id: number): Promise<WalleeTransaction>;
  /** Terminal transactions authorized since `since` that are in a paid state. */
  searchPaidTerminalTransactions(since: Date): Promise<WalleeTransaction[]>;
  /** Payment page transactions authorized since `since` that are paid. */
  searchPaidWebTransactions(since: Date): Promise<WalleeTransaction[]>;
  /** Creates an online payment; nobody can pay it before its page is opened. */
  createWebTransaction(transaction: NewWebTransaction): Promise<WalleeTransaction>;
  /** Address of the payment page; an unfinished payment continues there. */
  getPaymentPageUrl(transactionId: number): Promise<string>;
  /** The "Kunde" receipt text (40 columns, LF line ends), or null if none. */
  getCustomerReceiptText(transactionId: number): Promise<string | null>;
  /**
   * Checks a webhook's `x-signature` header over the raw body. Rejects with
   * `WalleeKeyUnavailableError` when the key it names can't be fetched.
   */
  isSignatureValid(signatureHeader: string, rawBody: string): Promise<boolean>;
  listWebhookListeners(): Promise<WalleeListener[]>;
}

export interface WalleeConfig {
  spaceId: number;
  userId: number;
  /** Null: no terminal here, only online payment. */
  terminalId: number | null;
  referenceEnv: TerminalReferenceEnv;
}

/**
 * Null while a part every Wallee payment needs is missing — nothing is then
 * offered and the webhook acknowledges without acting. The terminal
 * additionally needs `terminalId`.
 */
export function walleeConfig(): WalleeConfig | null {
  const spaceId = Number(walleeSpaceId.value());
  const userId = Number(walleeUserId.value());
  const terminalId = Number(walleeTerminalId.value()) || null;
  const prefix = walleeReferencePrefix.value().trim();
  if (!spaceId || !userId) return null;
  if (prefix !== "P" && prefix !== "S") {
    if (prefix) logger.error(`WALLEE_REFERENCE_PREFIX must be "P" or "S", got "${prefix}"`);
    return null;
  }
  return { spaceId, userId, terminalId, referenceEnv: prefix };
}

/** The name the setup script gives this project's webhook listener. */
export function walleeListenerName(projectId: string): string {
  return `machine-auth ${projectId}`;
}

let testApi: WalleeApi | null = null;

/** Replaces the SDK-backed API in tests; pass null to restore it. */
export function setWalleeApiForTest(api: WalleeApi | null): void {
  testApi = api;
}

let sdkApi: { key: string; api: WalleeApi } | null = null;

/** The API for the current configuration. Throws when it's incomplete. */
export async function walleeApi(): Promise<WalleeApi> {
  if (testApi) return testApi;
  // Nothing an emulator does may reach the real Wallee, whatever its config.
  if (isWalleeFakeActive()) return firestoreFakeWallee();
  const config = walleeConfig();
  if (!config) throw new Error("Wallee is not configured");
  const authKey = walleeAuthKey.value();
  const key = `${config.spaceId}:${config.userId}:${authKey}`;
  if (sdkApi?.key !== key) {
    sdkApi = { key, api: await createSdkApi(config, authKey) };
  }
  return sdkApi.api;
}

async function createSdkApi(config: WalleeConfig, authKey: string): Promise<WalleeApi> {
  const sdk = await import("wallee");
  const configuration = new sdk.Configuration({
    httpBearerAuth: new sdk.HttpBearerAuth(config.userId, authKey),
  });
  const transactions = new sdk.TransactionsService(configuration);
  const keys = new sdk.WebhookEncryptionKeysService(configuration);
  const listeners = new sdk.WebhookListenersService(configuration);
  const space = config.spaceId;
  const expand = new Set(TRANSACTION_EXPAND);

  /** Paid transactions since `since`, oldest first. */
  async function searchPaid(
    userInterfaceType: "TERMINAL" | "PAYMENT_PAGE",
    paidStates: ReadonlySet<string>,
    since: Date,
  ): Promise<WalleeTransaction[]> {
    const query = paidTransactionsQuery(userInterfaceType, paidStates, since);
    const found: WalleeTransaction[] = [];
    // The window is a few days of one workshop: a handful of pages at most.
    for (let offset = 0; offset < 2000; offset += 100) {
      const page = await transactions.getPaymentTransactionsSearch({
        space,
        query,
        limit: 100,
        offset,
        order: "authorizedOn:ASC",
        expand,
      });
      const data = page.data ?? [];
      found.push(...data.map(toWalleeTransaction));
      if (data.length < 100) break;
    }
    return found;
  }

  return {
    async getTransaction(id) {
      return toWalleeTransaction(
        await transactions.getPaymentTransactionsId({ id, space, expand }),
      );
    },
    async searchPaidTerminalTransactions(since) {
      return searchPaid("TERMINAL", WALLEE_PAID_STATES, since);
    },
    async searchPaidWebTransactions(since) {
      return searchPaid("PAYMENT_PAGE", WALLEE_WEB_PAID_STATES, since);
    },
    async createWebTransaction(transaction) {
      return toWalleeTransaction(
        await transactions.postPaymentTransactions({
          space,
          transactionCreate: webTransactionCreate(transaction, config.referenceEnv),
          expand,
        }),
      );
    },
    async getPaymentPageUrl(transactionId) {
      return transactions.getPaymentTransactionsIdPaymentPageUrl({ id: transactionId, space });
    },
    async getCustomerReceiptText(transactionId) {
      const res = await transactions.getPaymentTransactionsIdTerminalReceipts({
        id: transactionId,
        format: sdk.TerminalReceiptFormat.Txt,
        width: RECEIPT_WIDTH,
        space,
      });
      return customerReceiptText(res.data ?? []);
    },
    async isSignatureValid(signatureHeader, rawBody) {
      try {
        return await keys.isContentValid(signatureHeader, rawBody);
      } catch (err) {
        return judgeSignatureError(err);
      }
    },
    async listWebhookListeners() {
      const res = await listeners.getWebhooksListenersSearch({ space, limit: 100 });
      return (res.data ?? []).map((l) => ({
        id: l.id ?? 0,
        name: l.name ?? null,
        state: (l.state as string | undefined) ?? null,
      }));
    },
  };
}

/**
 * The key a webhook's signature names can't be fetched: made up, Wallee is
 * down, or it refuses our own auth key. The SDK doesn't tell these apart, so
 * it is no alert; a bad auth key fails the nightly reconcile, which is.
 */
export class WalleeKeyUnavailableError extends Error {}

/** `SdkExceptionErrorCodes` that say the signature itself is no good. */
const BAD_SIGNATURE_CODES: ReadonlySet<unknown> = new Set([
  "invalid_webhook_header",
  "invalid_content_signature",
  "signature_verification_failure",
]);

/**
 * The SDK throws for a signature it can't read, which the sender alone
 * decides: that is an invalid one, not a failure of ours. Exported for unit
 * tests.
 */
export function judgeSignatureError(err: unknown): false {
  const code = (err as { code?: unknown } | null)?.code;
  if (BAD_SIGNATURE_CODES.has(code)) return false;
  if (code === "unknown_public_key") throw new WalleeKeyUnavailableError((err as Error).message);
  throw err;
}

/** Wallee's search syntax. Exported for unit tests. */
export function paidTransactionsQuery(
  userInterfaceType: "TERMINAL" | "PAYMENT_PAGE",
  paidStates: ReadonlySet<string>,
  since: Date,
): string {
  const states = [...paidStates].map((s) => `state:${s}`).join(" OR ");
  return (
    `userInterfaceType:${userInterfaceType} ` +
    `authorizedOn:>="${since.toISOString()}" (${states})`
  );
}

/**
 * The request that creates an online payment. Only production may take real
 * money and it must never take simulated money, so the strategy is forced
 * either way instead of left to the space's configuration. Refuses a
 * reference of another environment. Exported for unit tests.
 */
export function webTransactionCreate(
  { reference, amount, lineItemName, returnUrl }: NewWebTransaction,
  env: TerminalReferenceEnv,
): TransactionCreate {
  if (parseWebPaymentReference(reference)?.env !== env) {
    throw new Error(`not a web payment reference of this environment: ${reference}`);
  }
  return {
    currency: "CHF",
    language: "de-CH",
    merchantReference: reference,
    // One line, because the lines must add up to the amount to the Rappen
    // and Wallee needs to know nothing about the visit.
    lineItems: [
      {
        uniqueId: "1",
        name: lineItemName,
        quantity: 1,
        amountIncludingTax: amount,
        type: "PRODUCT",
      },
    ],
    successUrl: returnUrl,
    failedUrl: returnUrl,
    completionBehavior: "COMPLETE_IMMEDIATELY",
    // We mail the Quittung ourselves.
    emailsDisabled: true,
    environmentSelectionStrategy:
      env === "P" ? "FORCE_PRODUCTION_ENVIRONMENT" : "FORCE_TEST_ENVIRONMENT",
  };
}

/**
 * Wallee leaves the connector configuration's references unresolved unless
 * asked. The card brand hangs off its connector; TWINT has no brand there,
 * only its payment method configuration (staging, 2026-10-19).
 */
const TRANSACTION_EXPAND = [
  "paymentConnectorConfiguration.connector.paymentMethodBrand",
  "paymentConnectorConfiguration.paymentMethodConfiguration",
];

/** Width of the terminal receipt Wallee renders for us (characters). */
export const RECEIPT_WIDTH = 40;

/** Wallee's id for the cardholder's receipt type ("Kunde"). */
const CUSTOMER_RECEIPT_TYPE_ID = 1562577925136;

/**
 * Picks the cardholder receipt out of a terminal-receipts response and
 * decodes it. Exported for unit tests.
 */
export function customerReceiptText(
  receipts: ReadonlyArray<{
    data?: string;
    mimeType?: string;
    receiptType?: { id?: number; name?: Record<string, string> };
  }>,
): string | null {
  const customer = receipts.find(
    (r) =>
      r.receiptType?.id === CUSTOMER_RECEIPT_TYPE_ID ||
      r.receiptType?.name?.["en-US"] === "Customer",
  );
  if (!customer?.data) return null;
  const text = Buffer.from(customer.data, "base64").toString("utf8");
  // CRLF from Wallee; trailing blank lines and padding carry no content.
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === "string" && value) return new Date(value);
  return null;
}

/** Brand names are proper names, so any language will do; German first. */
function localized(names: Record<string, string> | undefined): string | null {
  if (!names) return null;
  return names["de-CH"] || names["de-DE"] || names["en-US"] || Object.values(names)[0] || null;
}

/** The card method's configuration name says nothing about the card. */
const GENERIC_CARD_METHOD_NAME = "Credit / Debit Card";

/** A payment method without brands (TWINT) is named by its configuration. */
function methodName(name: string | undefined): string | null {
  return name && name !== GENERIC_CARD_METHOD_NAME ? name : null;
}

/**
 * Normalizes an SDK transaction (or the raw JSON of one, in tests).
 * Exported for unit tests.
 */
export function toWalleeTransaction(raw: unknown): WalleeTransaction {
  const t = raw as {
    id?: number;
    state?: string;
    authorizationAmount?: number;
    currency?: string;
    authorizedOn?: Date | string;
    merchantReference?: string;
    userInterfaceType?: string;
    terminal?: { id?: number };
    authorizationEnvironment?: string;
    paymentConnectorConfiguration?: {
      connector?: { paymentMethodBrand?: { name?: Record<string, string> } };
      paymentMethodConfiguration?: { name?: string };
    };
  };
  const connectorConfig = t.paymentConnectorConfiguration;
  return {
    id: Number(t.id),
    state: String(t.state ?? ""),
    authorizationAmount:
      typeof t.authorizationAmount === "number" ? t.authorizationAmount : null,
    currency: t.currency ?? null,
    authorizedOn: toDate(t.authorizedOn),
    merchantReference: t.merchantReference ?? null,
    userInterfaceType: t.userInterfaceType ?? null,
    terminalId: typeof t.terminal?.id === "number" ? t.terminal.id : null,
    authorizationEnvironment: t.authorizationEnvironment ?? null,
    paymentBrand:
      localized(connectorConfig?.connector?.paymentMethodBrand?.name) ??
      methodName(connectorConfig?.paymentMethodConfiguration?.name),
  };
}

/** A webhook delivery body. It carries ids only — never trust its `state`. */
export interface WalleeWebhookPayload {
  entityId: number;
  listenerEntityId: number;
  spaceId: number;
  state?: string;
  eventId?: number;
}

/** Null when the body isn't a webhook delivery. Exported for unit tests. */
export function parseWebhookPayload(rawBody: string): WalleeWebhookPayload | null {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const b = body as Partial<WalleeWebhookPayload>;
  if (
    typeof b?.entityId !== "number" ||
    typeof b.listenerEntityId !== "number" ||
    typeof b.spaceId !== "number"
  ) {
    return null;
  }
  return {
    entityId: b.entityId,
    listenerEntityId: b.listenerEntityId,
    spaceId: b.spaceId,
    state: typeof b.state === "string" ? b.state : undefined,
    eventId: typeof b.eventId === "number" ? b.eventId : undefined,
  };
}
