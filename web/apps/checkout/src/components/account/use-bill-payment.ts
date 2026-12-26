// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Paying an open bill on Wallee's page (ADR-0056), one at a time. The bill's
 * own `paidAt` stays the truth of the list; this only adds what the person is
 * waiting for: the way there and the answer on return.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import type {
  PrepareBillPaymentRequest,
  PrepareOnlinePaymentResponse,
} from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { rpcCallable } from "@modules/lib/rpc"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import {
  checkPayment,
  onPageRestored,
  paymentPage,
  PREPARE_SERVER_MESSAGE_CODES,
  REDIRECT_STUCK_MS,
} from "@/lib/online-payment"

export type BillPaymentPhase =
  | "starting"
  | "checking"
  | "paid"
  /** The person is done; Wallee is still capturing the money. */
  | "approved"
  | "failed"
  | "pending"
  | "unreachable"

export interface BillPayment {
  billId: string
  phase: BillPaymentPhase
}

export function useBillPayment({
  returnedBillId,
  dropReturn,
}: {
  /** The bill the person comes back from paying, once it is known to be
   * theirs and still open. */
  returnedBillId: string | null
  /** Takes the return out of the address, if it is there. */
  dropReturn: () => void | Promise<void>
}) {
  const functions = useFunctions()
  const [payment, setPayment] = useState<BillPayment | null>(null)
  const latest = useRef({ payment, dropReturn })
  useEffect(() => {
    latest.current = { payment, dropReturn }
  })
  const runRef = useRef(0)
  // As of now, not of the last render: two taps in one tick start one payment.
  const startingRef = useRef(false)
  const { mutate } = useAsyncMutation<PrepareOnlinePaymentResponse>({
    context: "bills.prepareBillPayment",
    errorMessage: "Die Zahlung konnte nicht gestartet werden. Bitte erneut versuchen.",
    serverMessageCodes: PREPARE_SERVER_MESSAGE_CODES,
  })

  const check = useCallback(
    async (billId: string) => {
      const run = ++runRef.current
      setPayment({ billId, phase: "checking" })
      const { status } = await checkPayment(
        functions,
        { billId },
        "watch",
        () => run === runRef.current,
      )
      if (run !== runRef.current) return
      setPayment(status === "none" || status === "denied" ? null : { billId, phase: status })
      // Not final yet, a reload should ask again.
      if (status !== "approved" && status !== "pending" && status !== "unreachable") {
        void latest.current.dropReturn()
      }
    },
    [functions],
  )

  const returned = useRef<string | null>(null)
  useEffect(() => {
    if (!returnedBillId || returned.current === returnedBillId) return
    returned.current = returnedBillId
    void check(returnedBillId)
  }, [returnedBillId, check])

  const pay = useCallback(
    async (billId: string) => {
      if (startingRef.current) return
      startingRef.current = true
      const run = ++runRef.current
      setPayment({ billId, phase: "starting" })
      const reset = () => {
        if (run !== runRef.current) return
        startingRef.current = false
        setPayment(null)
      }
      let answer: PrepareOnlinePaymentResponse
      try {
        answer = await mutate(async () => {
          const call = rpcCallable<PrepareBillPaymentRequest, PrepareOnlinePaymentResponse>(
            functions,
            "billingCall",
            "prepareBillPayment",
          )
          return (await call({ billId })).data
        })
      } catch {
        // The mutation hook has told the person.
        return reset()
      }
      if (run !== runRef.current) return
      if (answer.status === "paid") {
        startingRef.current = false
        setPayment({ billId, phase: "paid" })
        void latest.current.dropReturn()
        return
      }
      // First, or the browser's Back would ask for a result of this attempt.
      await latest.current.dropReturn()
      if (run !== runRef.current) return
      paymentPage.open(answer.paymentUrl)
      setTimeout(reset, REDIRECT_STUCK_MS)
    },
    [functions, mutate],
  )

  // Back from Wallee's page into the page as it was left: every button works
  // again. A payment that went through shows up in the bill itself.
  useEffect(
    () =>
      onPageRestored(() => {
        const left = latest.current.payment
        if (!startingRef.current || !left) return
        startingRef.current = false
        const run = ++runRef.current
        setPayment(null)
        void checkPayment(functions, { billId: left.billId }, "look").then(({ status }) => {
          if (run === runRef.current && (status === "paid" || status === "approved")) {
            setPayment({ billId: left.billId, phase: status })
          }
        })
      }),
    [functions],
  )

  // A watch must not outlive the page (and starts anew under StrictMode).
  useEffect(
    () => () => {
      runRef.current++
      returned.current = null
    },
    [],
  )

  return { payment, pay, recheck: check }
}
