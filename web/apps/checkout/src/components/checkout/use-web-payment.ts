// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Paying a visit on Wallee's page, on a person's own device (ADR-0056). The
 * server prices an attempt (`prepareWebPayment`), this browser goes to the
 * page, and whatever the person did there, the server says how it ended
 * (`checkWebPayment`) — the return address proves nothing.
 *
 * It is asked on the return, but also whenever a visit with an attempt is
 * opened again: the payment may have gone through after the person left.
 *
 * Like the terminal payment it lives in the wizard context: a settled visit
 * drops out of the open-checkout query, and the page must go on showing it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  lastOpenedWebAttempt,
  type CheckoutSummary,
  type CheckWebPaymentResponse,
  type ClosePersonInput,
  type PrepareOnlinePaymentResponse,
  type PrepareWebPaymentRequest,
} from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { rpcCallable } from "@modules/lib/rpc"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import type { CheckoutDoc } from "@modules/lib/firestore-entities"
import {
  checkPayment,
  onPageRestored,
  paymentPage,
  PREPARE_SERVER_MESSAGE_CODES,
  REDIRECT_STUCK_MS,
} from "@/lib/online-payment"
import { asCloseRefusal, VisitClosedError } from "./visit-closed"
import {
  forgetWebPaymentNote,
  readWebPaymentNote,
  writeWebPaymentNote,
} from "./web-payment-note"

export type WebPaymentPhase =
  /** On the way to Wallee's page: pricing the attempt, then leaving. */
  | "starting"
  | "checking"
  | "paid"
  /** The person is done; Wallee is still capturing the money. */
  | "approved"
  /** Declined, cancelled or timed out; nothing was charged. */
  | "failed"
  /** Wallee has not decided within the time we watched. */
  | "pending"
  /** The server could not be asked. */
  | "unreachable"
  /** Back from Wallee, but not in the session that left: nothing to show. */
  | "elsewhere"

export interface WebPaymentState {
  phase: WebPaymentPhase
  checkoutId: string | null
  /** CHF; null until it is known. */
  amount: number | null
  /** Where the Quittung goes. */
  payerEmail: string
  /** With "starting": from the failed payment's screen, not from step 3. */
  retry?: boolean
}

type OpenCheckout = Pick<CheckoutDoc, "webAttempts" | "webAttemptCount"> & { id: string }

interface UseWebPaymentArgs {
  /** False at the kiosk, where nobody can be sent to another page. */
  enabled: boolean
  /** The address says the person comes back from Wallee. */
  returned: boolean
  uid: string | null
  /** The session, or the account behind it, is still loading. */
  authLoading: boolean
  openCheckout: OpenCheckout | null
  openCheckoutLoading: boolean
  buildClosePayload: () => Promise<{
    personsPayload: ClosePersonInput[]
    summary: CheckoutSummary
  } | null>
  /** Stores the persons' pending edits, which leaving would lose. */
  saveEdits: () => Promise<unknown>
  /** The donation of the attempt, for step 3. */
  onTipRestored: (tip: number) => void
  /** Shows the paid or approved visit, wherever in the wizard the person is. */
  onPaid: () => void
  /** Takes the return out of the address, if it is there. */
  dropReturn: () => void | Promise<void>
}

function lastAttemptAmount(checkout: OpenCheckout | null): number | null {
  return lastOpenedWebAttempt(checkout?.webAttempts)?.[1].amount ?? null
}

/** Nothing left for the person to do. */
const isDone = (status: string): status is "paid" | "approved" =>
  status === "paid" || status === "approved"

const visitIsClosed = (err: unknown): boolean =>
  (err as { details?: { reason?: unknown } | null } | null)?.details?.reason ===
    "checkout-closed" || asCloseRefusal(err) instanceof VisitClosedError

export function useWebPayment(args: UseWebPaymentArgs) {
  const { enabled, returned, uid, authLoading, openCheckout, openCheckoutLoading } = args
  const functions = useFunctions()
  const latest = useRef(args)
  useEffect(() => {
    latest.current = args
  })

  const [state, setState] = useState<WebPaymentState | null>(null)
  // The session whose earlier payment was looked up, once per page.
  const [askedFor, setAskedFor] = useState<string | null>(null)
  // An answer the person no longer waits for must not repaint the page.
  const runRef = useRef(0)
  // As of now, not of the last render: two taps in one tick start one payment.
  const phaseRef = useRef<WebPaymentPhase | null>(null)
  const show = useCallback((next: WebPaymentState | null) => {
    phaseRef.current = next?.phase ?? null
    setState(next)
  }, [])

  const prepare = useAsyncMutation<PrepareOnlinePaymentResponse>({
    context: "checkout.prepareWebPayment",
    errorMessage: "Die Zahlung konnte nicht gestartet werden. Bitte erneut versuchen.",
    serverMessageCodes: PREPARE_SERVER_MESSAGE_CODES,
  })
  const { mutate: prepareMutate } = prepare

  const showDone = useCallback(
    (phase: "paid" | "approved", checkoutId: string, amount: number | null, payerEmail: string) => {
      const { uid, onPaid } = latest.current
      if (uid) writeWebPaymentNote({ uid, checkoutId, seen: true })
      show({ phase, checkoutId, amount, payerEmail })
      onPaid()
    },
    [show],
  )

  /** Asks how the payment stands and shows it. `quiet`: only when it is paid
   * or approved; otherwise the person goes on with the visit. */
  const check = useCallback(
    async (checkoutId: string, amount: number | null, quiet: boolean) => {
      const run = ++runRef.current
      show({ phase: "checking", checkoutId, amount, payerEmail: "" })
      const result = await checkPayment(
        functions,
        { checkoutId },
        quiet ? "look" : "watch",
        () => run === runRef.current,
      )
      if (run !== runRef.current) return
      const answer: Partial<CheckWebPaymentResponse> =
        result.status === "denied" || result.status === "unreachable" ? {} : result
      const known = {
        checkoutId,
        amount: answer.amount ?? amount,
        payerEmail: answer.payerEmail ?? "",
      }
      if (isDone(result.status)) {
        showDone(result.status, checkoutId, known.amount, known.payerEmail)
        return
      }
      // Another visit may be open by now: machine time that came too late for
      // this payment opens one as it settles.
      const stillOpen = latest.current.openCheckout?.id === checkoutId
      if (answer.tip !== undefined && stillOpen) latest.current.onTipRestored(answer.tip)
      if (quiet || result.status === "none") {
        // Without its visit there is nothing left to ask about.
        if (!stillOpen && result.status !== "unreachable") {
          forgetWebPaymentNote()
        }
        show(null)
        return
      }
      show({ ...known, phase: result.status === "denied" ? "elsewhere" : result.status })
    },
    [functions, show, showDone],
  )

  /** Looks without touching the page, unless the payment went through. */
  const lookAside = useCallback(
    async (checkoutId: string) => {
      const run = runRef.current
      const result = await checkPayment(functions, { checkoutId }, "look")
      if (run !== runRef.current) return
      if (result.status !== "paid" && result.status !== "approved") return
      showDone(result.status, checkoutId, result.amount ?? null, result.payerEmail ?? "")
    },
    [functions, showDone],
  )

  // ── An earlier payment, on arrival ────────────────────────────────────
  const note = useMemo(() => (enabled ? readWebPaymentNote(uid) : null), [enabled, uid])
  const ready = enabled && !authLoading && !!uid && !openCheckoutLoading
  const withAttempt = openCheckout?.webAttemptCount ? openCheckout.id : null
  // That visit was never paid online, so there is nothing to show at all.
  const outlived =
    returned && ready && !!note?.seen && !!openCheckout && !withAttempt &&
    note.checkoutId !== openCheckout.id
  const target = returned
    ? // The address outlives the payment it was for: a result already shown
      // must not hide the visit open now.
      ((note?.seen && openCheckout && note.checkoutId !== openCheckout.id
        ? null
        : note?.checkoutId) ?? withAttempt)
    : (withAttempt ??
      (note && !note.seen && note.checkoutId !== openCheckout?.id ? note.checkoutId : null))
  const targetAmount = target === openCheckout?.id ? lastAttemptAmount(openCheckout) : null
  useEffect(() => {
    if (!ready || askedFor === uid) return
    if (target) {
      setAskedFor(uid)
      void check(target, targetAmount, !returned)
    } else if (!returned || outlived) {
      setAskedFor(uid)
      if (outlived) void latest.current.dropReturn()
    }
  }, [ready, askedFor, uid, target, targetAmount, returned, outlived, check])

  // What the page shows before that effect has run, or when it can't: nothing
  // that offers to pay (again) before the answer is in.
  const arriving: WebPaymentState | null = useMemo(() => {
    if (!enabled || outlived || (uid && askedFor === uid)) return null
    const blank = { checkoutId: target, amount: targetAmount, payerEmail: "" }
    if (returned) {
      const lost = !authLoading && (!uid || (ready && !target))
      return { ...blank, phase: lost ? "elsewhere" : "checking" }
    }
    return ready && target ? { ...blank, phase: "checking" } : null
  }, [enabled, uid, askedFor, target, targetAmount, returned, outlived, authLoading, ready])

  // ── The visit closes under the page ───────────────────────────────────
  // Paid in another tab or app, and settled by the webhook.
  const paying = useRef<string | null>(null)
  useEffect(() => {
    if (!enabled || openCheckoutLoading) return
    const closed = paying.current
    if (closed && closed === openCheckout?.id) return
    paying.current = withAttempt
    if (!closed) return
    const phase = phaseRef.current
    if (phase === "pending" || phase === "failed" || phase === "unreachable") {
      void check(closed, null, false)
    } else if (!phase) {
      void lookAside(closed)
    }
  }, [enabled, withAttempt, openCheckout?.id, openCheckoutLoading, check, lookAside])

  // ── To Wallee's page ──────────────────────────────────────────────────
  const start = useCallback(async () => {
    const checkoutId = openCheckout?.id
    if (!enabled || !checkoutId || phaseRef.current === "starting") return
    const before = phaseRef.current === "failed" ? state : null
    const run = ++runRef.current
    setAskedFor(uid)
    show({
      phase: "starting",
      checkoutId,
      amount: before?.amount ?? null,
      payerEmail: before?.payerEmail ?? "",
      retry: !!before,
    })
    const giveUp = () => {
      if (run === runRef.current) show(before)
    }

    let answer: PrepareOnlinePaymentResponse
    try {
      const payload = await latest.current.buildClosePayload()
      if (!payload) return giveUp()
      await latest.current.saveEdits()
      answer = await prepareMutate(async () => {
        const call = rpcCallable<PrepareWebPaymentRequest, PrepareOnlinePaymentResponse>(
          functions,
          "billingCall",
          "prepareWebPayment",
        )
        try {
          const res = await call({
            checkoutId,
            persons: payload.personsPayload,
            summary: payload.summary,
          })
          return res.data
        } catch (err) {
          if (!visitIsClosed(err)) throw err
          // Most likely an earlier attempt that Wallee has just settled.
          const { status } = await checkPayment(functions, { checkoutId }, "look")
          if (isDone(status)) return { status: "paid" }
          throw new VisitClosedError()
        }
      })
    } catch {
      // The mutation hook has told the person.
      return giveUp()
    }
    if (run !== runRef.current) return
    if (answer.status === "paid") {
      await check(checkoutId, null, false)
      return
    }
    if (uid) writeWebPaymentNote({ uid, checkoutId, seen: false })
    // First, or the browser's Back would ask for a result of this attempt.
    await latest.current.dropReturn()
    if (run !== runRef.current) return
    paymentPage.open(answer.paymentUrl)
    setTimeout(giveUp, REDIRECT_STUCK_MS)
  }, [enabled, openCheckout?.id, state, uid, show, functions, prepareMutate, check])

  // Back from Wallee's page into the page as it was left: usable at once,
  // and the donation is still there. Paying again asks the server first.
  useEffect(() => {
    if (!enabled) return
    return onPageRestored(() => {
      const checkoutId = latest.current.openCheckout?.id
      if (phaseRef.current !== "starting") return
      runRef.current++
      show(null)
      if (checkoutId) void lookAside(checkoutId)
    })
  }, [enabled, show, lookAside])

  const recheck = useCallback(() => {
    if (state?.checkoutId) void check(state.checkoutId, state.amount, false)
  }, [state, check])

  /** The person has left the page: forgets the payment, and leaves the
   * address alone, or it would take them back. */
  const forget = useCallback(() => {
    runRef.current++
    show(null)
  }, [show])

  /** Done with the result (or with waiting for it): back to the visit. */
  const clear = useCallback(() => {
    forget()
    void latest.current.dropReturn()
  }, [forget])

  // A watch must not outlive the page.
  useEffect(
    () => () => {
      runRef.current++
    },
    [],
  )

  const webPayment = state ?? arriving
  return {
    webPayment,
    /** Its screen replaces the visit. On the way to Wallee's page step 3 stays
     * as it is, except when that starts from a failed payment's screen. */
    webPaymentShown: !!webPayment && (webPayment.phase !== "starting" || !!webPayment.retry),
    start,
    recheck,
    clear,
    forget,
  }
}
