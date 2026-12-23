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

/** One per kind of data; names what the account can do, not a collection. */
export const CAPABILITIES = [
  "catalog.read",
  "bills.read",
  "visits.read",
  "usage.read",
  "people.read",
  "machines.read",
] as const;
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
  /** No users doc or no sign-in, disabled, or a role without any rights. */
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

const REFUSED = "This account has no access.";

/** The account's rights right now. Throws `AccessRefusedError` if none. */
export async function resolveAccount(uid: string): Promise<AccountAccess> {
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
  if (!authUser || authUser.disabled || capabilities.length === 0) {
    throw new AccessRefusedError("account", REFUSED);
  }
  return { uid, capabilities };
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
 * person approved. Every capability so far only reads.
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

/** The signed-in person of an admin page, as an account with rights. */
export async function requirePageAccount(
  request: CallableRequest<unknown>
): Promise<AccountAccess> {
  if (!request.auth) throw new HttpsError("unauthenticated", "Nicht angemeldet.");
  if (isKioskPrincipal(request.auth.uid, request.auth.token)) throw pageRefusal();
  try {
    return await resolveAccount(request.auth.uid);
  } catch (err) {
    throw err instanceof AccessRefusedError ? pageRefusal() : err;
  }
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
