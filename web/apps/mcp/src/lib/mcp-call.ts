// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The MCP methods of `authCall` (ADR-0055), typed by the shared contract. */

import { useCallback, useEffect, useState } from "react"
import type { Functions } from "firebase/functions"
import {
  MCP_ERROR_REASONS,
  type McpCallables,
  type McpErrorReason,
  type McpMethod,
} from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { reportRpcError, rpcCallable } from "@modules/lib/rpc"

/** The codes these methods use for a German reason meant for the person. */
export const MCP_MESSAGE_CODES = [
  "functions/failed-precondition",
  "functions/permission-denied",
  "functions/not-found",
  "functions/invalid-argument",
] as const

export async function mcpCall<M extends McpMethod>(
  functions: Functions,
  method: M,
  payload: McpCallables[M]["request"],
): Promise<McpCallables[M]["response"]> {
  const fn = rpcCallable<McpCallables[M]["request"], McpCallables[M]["response"]>(
    functions,
    "authCall",
    method,
  )
  return (await fn(payload)).data
}

export function mcpErrorReason(err: unknown): McpErrorReason | null {
  const reason = (err as { details?: { reason?: unknown } } | null)?.details?.reason
  return MCP_ERROR_REASONS.find((known) => known === reason) ?? null
}

const REFUSALS: readonly unknown[] = ["functions/permission-denied", "functions/failed-precondition"]

export type McpLoaded<T> =
  | { state: "loading" }
  | { state: "ready"; data: T }
  /** Unknown, expired or somebody else's; the server does not say which. */
  | { state: "expired" }
  /** Trying again changes nothing: not this account, or not this page any more. */
  | { state: "refused"; message: string; reason: McpErrorReason | null }
  | { state: "error" }

/** Loads what a page shows. `payload` is compared by value. */
export function useMcpLoad<M extends McpMethod>(
  method: M,
  payload: McpCallables[M]["request"],
): { loaded: McpLoaded<McpCallables[M]["response"]>; reload: () => void } {
  type Res = McpCallables[M]["response"]
  const functions = useFunctions()
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify([method, payload, attempt])
  // Kept with its key: after a change the old answer must not show for even
  // one render under the new address.
  const [answer, setAnswer] = useState<{ key: string; loaded: McpLoaded<Res> } | null>(null)

  useEffect(() => {
    let live = true
    const [, request] = JSON.parse(key) as [M, McpCallables[M]["request"]]
    mcpCall(functions, method, request)
      .then((data) => live && setAnswer({ key, loaded: { state: "ready", data } }))
      .catch((err: unknown) => {
        if (!live) return
        const reason = mcpErrorReason(err)
        if (reason === "expired") {
          setAnswer({ key, loaded: { state: "expired" } })
          return
        }
        const { code, message } = err as { code?: unknown; message?: unknown }
        if (REFUSALS.includes(code) && typeof message === "string") {
          setAnswer({ key, loaded: { state: "refused", message, reason } })
          return
        }
        reportRpcError(functions, method, "authCall", method, err)
        setAnswer({ key, loaded: { state: "error" } })
      })
    return () => {
      live = false
    }
  }, [functions, method, key])

  const reload = useCallback(() => setAttempt((n) => n + 1), [])
  return { loaded: answer?.key === key ? answer.loaded : { state: "loading" }, reload }
}
