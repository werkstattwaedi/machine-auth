// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Asking the server how a payment on Wallee's page stands (ADR-0055), for a
 * visit and for an open bill. The page never judges by the address the person
 * came back to: only the server's answer counts.
 */

import type { Functions } from "firebase/functions"
import type {
  CheckWebPaymentRequest,
  CheckWebPaymentResponse,
} from "@oww/shared"
import { reportRpcError, rpcCallable } from "@modules/lib/rpc"

/** A card payment can take some seconds to become final after the return. */
export const PAYMENT_WATCH_MS = 20_000
export const PAYMENT_POLL_MS = 2_000
/** A single look, before the page goes on without an answer. */
export const PAYMENT_LOOK_MS = 8_000
/** Still here that long after leaving for Wallee: the way there was stopped. */
export const REDIRECT_STUCK_MS = 15_000

/** The callables' refusals carry a German reason. */
export const PREPARE_SERVER_MESSAGE_CODES: readonly string[] = [
  "functions/failed-precondition",
  // Another tab is preparing a payment for the same thing right now.
  "functions/aborted",
]

export type PaymentCheck =
  | CheckWebPaymentResponse
  /** No answer: offline, or the server or Wallee is down. */
  | { status: "unreachable" }
  /** Not this session's visit or bill. */
  | { status: "denied" }

const DENIED_CODES: readonly unknown[] = [
  "functions/permission-denied",
  "functions/unauthenticated",
  "functions/not-found",
]

const TIMED_OUT = Symbol("timed out")

function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * Asks once (`look`), or again and again until the payment is decided or the
 * time is up (`watch`). Never rejects. `isCurrent` ends a watch nobody waits
 * for any more.
 */
export async function checkPayment(
  functions: Functions,
  target: CheckWebPaymentRequest,
  mode: "look" | "watch",
  isCurrent: () => boolean = () => true,
): Promise<PaymentCheck> {
  const call = rpcCallable<CheckWebPaymentRequest, CheckWebPaymentResponse>(
    functions,
    "billingCall",
    "checkWebPayment",
  )
  const deadline = Date.now() + (mode === "watch" ? PAYMENT_WATCH_MS : PAYMENT_LOOK_MS)
  let last: PaymentCheck = { status: "unreachable" }
  let lastError: unknown = null
  for (;;) {
    try {
      const answer = await within(call(target), Math.max(0, deadline - Date.now()))
      if (answer === TIMED_OUT) break
      last = answer.data
      if (last.status !== "pending") return last
    } catch (err) {
      if (DENIED_CODES.includes((err as { code?: unknown } | null)?.code)) {
        return { status: "denied" }
      }
      lastError = err
    }
    if (mode === "look" || !isCurrent()) break
    if (Date.now() + PAYMENT_POLL_MS >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, PAYMENT_POLL_MS))
    if (!isCurrent()) break
  }
  if (last.status === "unreachable" && lastError) {
    reportRpcError(functions, "checkWebPayment", "billingCall", "checkWebPayment", lastError)
  }
  return last
}

/** Leaves for Wallee's page. An object, so that tests can stay here. */
export const paymentPage = {
  open(url: string): void {
    window.location.assign(url)
  },
}

/**
 * Calls back when the browser's Back brings this page out of its cache just
 * as it was left: with a button that still waits for Wallee's page.
 */
export function onPageRestored(callback: () => void): () => void {
  const listener = (e: PageTransitionEvent) => {
    if (e.persisted) callback()
  }
  window.addEventListener("pageshow", listener)
  return () => window.removeEventListener("pageshow", listener)
}
