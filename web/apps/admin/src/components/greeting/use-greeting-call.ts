// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useFunctions } from "@modules/lib/firebase-context"
import { rpcCallable } from "@modules/lib/rpc"
import {
  useAsyncMutation,
  type UseAsyncMutationOptions,
} from "@modules/hooks/use-async-mutation"

/** The greeting callables refuse with a German reason meant for the admin. */
const SERVER_MESSAGE_CODES = [
  "functions/invalid-argument",
  "functions/failed-precondition",
  "functions/not-found",
] as const

/** One of the `catalogCall` greeting methods; the hook owns the error toast. */
export function useGreetingCall<Req, Res = { id: string }>(
  method:
    | "saveGreetingRule"
    | "deleteGreetingRule"
    | "saveGreetingIllustration"
    | "deleteGreetingIllustration"
    | "saveGreetingSettings",
  options: Pick<UseAsyncMutationOptions, "errorMessage" | "successMessage">,
) {
  const functions = useFunctions()
  const { mutate, ...state } = useAsyncMutation<Res>({
    context: `admin.${method}`,
    serverMessageCodes: SERVER_MESSAGE_CODES,
    ...options,
  })
  return {
    ...state,
    call: (payload: Req) =>
      mutate(async () =>
        (await rpcCallable<Req, Res>(functions, "catalogCall", method)(payload)).data,
      ),
  }
}
