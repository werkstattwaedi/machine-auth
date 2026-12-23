// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Client wrapper for the grouped callable dispatchers (#277).
 *
 * The backend collapsed ~20 individual `onCall` functions into four domain
 * dispatchers (authCall / membershipCall / billingCall / catalogCall) so a
 * session reuses one warm instance per domain instead of cold-starting each
 * function. On the wire each dispatcher takes a `{ method, payload }` envelope.
 *
 * `rpcCallable` mirrors `httpsCallable`: it returns a function you call with
 * the payload and `await` for an `HttpsCallableResult<Res>` (i.e. `.data`),
 * so call sites swap `httpsCallable(functions, "purchaseMembership")` for
 * `rpcCallable(functions, "membershipCall", "purchaseMembership")` and leave
 * the rest of the call unchanged.
 *
 * `RpcMethod` is the central registry of which method lives in which group —
 * the one place to look when adding or moving a callable.
 *
 * `reportRpcError` is the telemetry hook for background RPCs whose failures
 * are otherwise swallowed (fetch-and-degrade UI); see ADR-0025 for the
 * client-error telemetry contract.
 */

import {
  httpsCallable,
  type Functions,
  type HttpsCallableResult,
} from "firebase/functions"
import { getClientSessionId } from "./client-session"
import { BUILD_VERSION } from "./build-version"
import { isClientOutdatedError, reportClientOutdated } from "./client-outdated"

export type RpcGroup =
  | "authCall"
  | "membershipCall"
  | "billingCall"
  | "catalogCall"
  | "courseCall"

/** Method names per group (mirrors the server-side dispatcher handler maps). */
export const RpcMethod = {
  authCall: [
    "createUser",
    "updateUserEmail",
    "grantPermission",
    "revokePermission",
    "checkAccountExists",
    "checkPhoneAccountExists",
    "requestLoginCode",
    "verifyLoginCode",
    "verifyLoginCodeKiosk",
    "exchangeKioskSession",
    "getKioskElevationOptions",
    "requestKioskElevation",
    "verifyKioskElevation",
    "verifyMagicLink",
    "resolveTag",
    "verifyTagCheckout",
    "probeTag",
    "reportKioskStatus",
    // Web app of the MCP server (ADR-0055); types in `McpCallables`.
    "mcpGetAuthRequest",
    "mcpApproveAuthRequest",
    "mcpDenyAuthRequest",
    "mcpListConnections",
    "mcpDisconnect",
    "mcpGetQuery",
    "mcpFillQuery",
    "mcpGetPage",
    "mcpSendSelection",
  ],
  membershipCall: [
    "purchaseMembership",
    "inviteFamilyMember",
    "getFamilyInviteInfo",
    "listMyFamilyInvites",
    "acceptFamilyInvite",
    "acceptFamilyInviteNewAccount",
    "rejectFamilyInvite",
    "revokeFamilyInvite",
    "removeFamilyMember",
    "cancelMembership",
    "cancelMembershipAutoRenew",
    "adminCreateMembership",
    "adminExtendMembership",
    "adminAddFamilyMember",
  ],
  billingCall: [
    "getInvoiceDownloadUrl",
    "closeCheckoutAndGetPayment",
    "prepareTerminalPayment",
    "reportTerminalApproval",
    "prepareWebPayment",
    "prepareBillPayment",
    "checkWebPayment",
    "adminMarkBillsPaid",
    "correctCheckouts",
    "getSameDayVisits",
    "cancelVisit",
  ],

  courseCall: [
    "listMyCourses",
    "getCourse",
    "setCoursePermissionType",
    "setAttendance",
    "checkParticipantEmail",
    "linkParticipant",
    "assignCourseBadge",
    "setParticipantChoice",
    "closeCourse",
    "listEdooboxLeaders",
    "countLeaderCourses",
    "setEdooboxLeader",
    "unlinkCourseParticipant",
  ],

  catalogCall: [
    "getPriceListPdfUrl",
    "upsertCatalogItem",
    "previewCatalogImport",
    "applyCatalogImport",
    "saveGreetingRule",
    "deleteGreetingRule",
    "saveGreetingIllustration",
    "deleteGreetingIllustration",
    "saveGreetingSettings",
  ],
} as const

/**
 * Since 0.15 the Functions SDK appends the HTTP status to every message
 * ("… [400]"). Ours are German sentences shown as they are.
 */
function dropHttpStatus(err: unknown): void {
  if (!(err instanceof Error)) return
  const { code } = err as { code?: unknown }
  if (typeof code !== "string" || !code.startsWith("functions/")) return
  err.message = err.message.replace(/ \[\d+\]$/, "")
}

export function rpcCallable<Req = unknown, Res = unknown>(
  functions: Functions,
  group: RpcGroup,
  method: string
): (payload: Req) => Promise<HttpsCallableResult<Res>> {
  const fn = httpsCallable<
    { method: string; payload: Req; clientVersion: string },
    Res
  >(functions, group)
  return async (payload: Req) => {
    try {
      // The dispatcher refuses an app older than config/clients.minVersion
      // (#845); that refusal opens the reload screen instead of leaving the
      // user with a puzzling error toast only.
      return await fn({ method, payload, clientVersion: BUILD_VERSION })
    } catch (err) {
      dropHttpStatus(err)
      if (isClientOutdatedError(err)) reportClientOutdated()
      throw err
    }
  }
}


/**
 * Fire-and-forget telemetry for a failed RPC whose error is otherwise
 * swallowed by the caller (background fetches that degrade to an empty UI,
 * like the pending-invites banner). Mirrors `reportQueryError` in
 * `firestore.ts`: logs to console and to Cloud Logging via `logClientError`.
 * Never throws. `context` must not contain user-specific values.
 */
export function reportRpcError(
  functions: Functions,
  context: string,
  group: RpcGroup,
  method: string,
  err: unknown
): void {
  if (isClientOutdatedError(err)) return
  const sessionId = getClientSessionId()
  const e = (err ?? {}) as { code?: unknown; name?: unknown; message?: unknown }
  const code = String(e.code ?? e.name ?? "unknown")
  // Same 200-char cap as useAsyncMutation (ADR-0025): app-level errors could
  // theoretically contain user data; the server caps again as second line of
  // defence.
  const message = (
    typeof e.message === "string" ? e.message : String(err)
  ).slice(0, 200)
  const path = `${group}.${method}`
  // eslint-disable-next-line no-console
  console.error("[rpc] error", { path, context, code, message, sessionId })

  try {
    httpsCallable(functions, "logClientError")({
      sessionId,
      context,
      code,
      message,
      path,
      userAgent:
        typeof navigator !== "undefined" ? (navigator.userAgent ?? "") : "",
      version: BUILD_VERSION,
    }).catch(() => {
      // Swallow: telemetry failure must never surface to the UI.
    })
  } catch {
    // Swallow synchronous init errors for the same reason.
  }
}

// Keep-warm pings (ADR-0037). A dispatcher's first call of the day pays the
// container cold start; UI surfaces that know a call is imminent (login page
// → authCall, checkout wizard → billingCall, …) fire a no-op ping on mount
// so the instance is warm before the user submits. The server answers
// `ping` centrally in dispatchRpc.
const warmedAt = new Map<RpcGroup, number>()
// Instances idle out after ~15 min; the TTL only prevents rapid remounts
// from spamming pings, so a few minutes is plenty.
const PREWARM_TTL_MS = 4 * 60_000

/**
 * Fire-and-forget keep-warm ping for a dispatcher group, deduped per group
 * for PREWARM_TTL_MS. Never throws and never surfaces errors — a failed
 * prewarm must not affect the UI.
 */
export function prewarm(functions: Functions, group: RpcGroup): void {
  const last = warmedAt.get(group)
  if (last !== undefined && Date.now() - last < PREWARM_TTL_MS) return
  warmedAt.set(group, Date.now())
  httpsCallable(functions, group)({ method: "ping", payload: {} }).catch(
    () => {
      // Allow a retry on the next mount after a failed warm.
      warmedAt.delete(group)
    }
  )
}

/** Test hook: clear the prewarm dedupe state. */
export function resetPrewarmForTest(): void {
  warmedAt.clear()
}
