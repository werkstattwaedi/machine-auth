// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What an account may do through the MCP server and its pages (ADR-0055).
 *
 * Rights belong to the account. A tool names the capability it needs and
 * what the call touches; it never asks "is this an admin?". The account is
 * read on every call, from `users.roles` and not from the `admin` claim,
 * which is a copy that can lag behind. So removing the role, or disabling
 * the sign-in, stops the next call.
 */

import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import type { McpErrorReason, McpScope } from "@oww/shared";
import { mayUseMcp } from "./config";

/** One per kind of data; names what the account can do, not a collection. */
export const READ_CAPABILITIES = [
  "catalog.read",
  "bills.read",
  "visits.read",
  "usage.read",
  "people.read",
  "machines.read",
  "greetings.read",
] as const;
/** Needed to propose a change of that kind, and again to apply it (ADR-0057). */
export const WRITE_CAPABILITIES = [
  "greetings.write",
  "memberships.write",
  "machines.write",
  "people.write",
  "catalog.write",
  "visits.write",
  "bills.write",
] as const;
export type WriteCapability = (typeof WRITE_CAPABILITIES)[number];
export const CAPABILITIES = [...READ_CAPABILITIES, ...WRITE_CAPABILITIES] as const;
export type Capability = (typeof CAPABILITIES)[number];

/**
 * What a call touches. Nobody has a limited capability yet, so nothing reads
 * it today. It is required anyway: a right limited to one workshop can then
 * be checked here, without going through every tool again.
 */
export interface Touched {
  collection: string;
  /** The documents, or "any" for a query that is not narrowed to some. */
  ids: readonly string[] | "any";
}

export interface AccountAccess {
  uid: string;
  capabilities: readonly Capability[];
}

export type RefusalReason =
  /** No users doc or no sign-in, disabled, no rights, or a domain not let in. */
  | "account"
  /** The account lacks this capability. */
  | "capability"
  /** The approval did not include the scope. */
  | "scope";

/** Carries no personal data: safe to log and to show to Claude. */
export class AccessRefusedError extends Error {
  constructor(
    readonly reason: RefusalReason,
    message: string
  ) {
    super(message);
    this.name = "AccessRefusedError";
  }
}

function capabilitiesOf(roles: unknown): readonly Capability[] {
  return Array.isArray(roles) && roles.includes("admin") ? CAPABILITIES : [];
}

/**
 * A kiosk session acts for a member through a made-up uid
 * (`tag:<uid>:<nonce>`, ADR-0022). It would find no account below either;
 * refusing it by name keeps that true if the lookup ever changes.
 */
function isKioskPrincipal(uid: string, claims: Record<string, unknown> = {}): boolean {
  return uid.startsWith("tag:") || !!claims.actsAs || !!claims.tagCheckout;
}

interface Emails {
  /** `users.email`, stored trimmed and in lower case (ADR-0043). */
  account: unknown;
  google: string | undefined;
}

/** Whether the linked Google account has the account's own address. */
function isOwnGoogleAccount(emails: Emails): emails is Emails & { google: string } {
  return !!emails.google && emails.google === emails.account;
}

const REFUSED = "This account has no access.";

/** The account's rights right now. Throws `AccessRefusedError` if none. */
export async function resolveAccount(uid: string): Promise<AccountAccess> {
  const { capabilities, emails } = await loadAccount(uid);
  // As at the approval: a changed address must not carry a connection along.
  if (!isOwnGoogleAccount(emails)) throw new AccessRefusedError("account", REFUSED);
  return { uid, capabilities };
}

async function loadAccount(uid: string): Promise<AccountAccess & { emails: Emails }> {
  if (!uid || isKioskPrincipal(uid)) throw new AccessRefusedError("account", REFUSED);
  const [user, authUser] = await Promise.all([
    getFirestore().collection("users").doc(uid).get(),
    getAuth()
      .getUser(uid)
      .catch((err: { code?: string }) => {
        // Anything else is a fault and must not read as "no access".
        if (err.code === "auth/user-not-found") return null;
        throw err;
      }),
  ]);
  const capabilities = capabilitiesOf(user.get("roles"));
  const email: unknown = user.get("email");
  // Checked on every call like the role, so it also stops what is connected.
  if (!authUser || authUser.disabled || capabilities.length === 0 || !mayUseMcp(email)) {
    throw new AccessRefusedError("account", REFUSED);
  }
  const google = authUser.providerData.find((p) => p.providerId === "google.com");
  return {
    uid,
    capabilities,
    emails: { account: email, google: google?.email?.trim().toLowerCase() },
  };
}

function check(access: AccountAccess, capability: Capability, _touched: readonly Touched[]): void {
  if (!access.capabilities.includes(capability)) {
    throw new AccessRefusedError("capability", `This account may not use ${capability}.`);
  }
}

interface Caller {
  uid: string;
  scopes: readonly McpScope[];
}

/** Gate of an MCP tool that reads no collection itself. */
export async function requireToolAccount(caller: Caller): Promise<AccountAccess> {
  if (!caller.scopes.includes("read")) {
    throw new AccessRefusedError("scope", "The approval does not include reading.");
  }
  return resolveAccount(caller.uid);
}

/**
 * Gate of an MCP tool: the overlap of what the account may do and what the
 * person approved. Proposing a change needs no scope of its own: it changes
 * nothing, and applying it is up to a person on our page.
 */
export async function requireCapability(
  caller: Caller,
  capability: Capability,
  touched: readonly Touched[]
): Promise<AccountAccess> {
  const access = await requireToolAccount(caller);
  check(access, capability, touched);
  return access;
}

export interface PageAccount extends AccountAccess {
  /** `users.email`, which is also the address of the Google account. */
  email: string;
}

/**
 * The signed-in person of a page of the web app, as an account with rights.
 *
 * The session must be Google's, with the account's own address: a login code
 * reaches whoever reads the mail. Rights come first: someone without any is
 * told just that.
 */
export async function requirePageAccount(request: CallableRequest<unknown>): Promise<PageAccount> {
  if (!request.auth) throw new HttpsError("unauthenticated", "Nicht angemeldet.");
  const { uid, token } = request.auth;
  if (isKioskPrincipal(uid, token)) throw pageRefusal();
  let account;
  try {
    account = await loadAccount(uid);
  } catch (err) {
    throw err instanceof AccessRefusedError ? pageRefusal() : err;
  }
  if (token.firebase?.sign_in_provider !== "google.com") {
    throw pageError(
      "permission-denied",
      "Bitte melde dich mit Google an.",
      "google-sign-in-required"
    );
  }
  const { emails, capabilities } = account;
  if (!isOwnGoogleAccount(emails)) {
    throw pageError(
      "permission-denied",
      "Die Adresse deines Google-Kontos ist nicht die deines OWW-Kontos.",
      "google-email-mismatch"
    );
  }
  return { uid, capabilities, email: emails.google };
}

/**
 * Gate of a page that shows real data. The viewer's own right counts, not
 * that of whoever asked Claude for it.
 */
export function requirePageCapability(
  access: AccountAccess,
  capability: Capability,
  touched: readonly Touched[]
): void {
  try {
    check(access, capability, touched);
  } catch (err) {
    throw err instanceof AccessRefusedError ? pageRefusal() : err;
  }
}

/** A refusal the page reacts to by its reason. */
export function pageError(
  code: "permission-denied" | "not-found" | "failed-precondition",
  message: string,
  reason: McpErrorReason
): HttpsError {
  return new HttpsError(code, message, { reason });
}

function pageRefusal(): HttpsError {
  return new HttpsError("permission-denied", "Dafür fehlt dir die Berechtigung.");
}
