// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react"
import {
  createFileRoute,
  useLocation,
  useNavigate,
} from "@tanstack/react-router"
import {
  PAYMENT_METHOD_INFO,
  PAYMENT_TERMINAL_FEATURE,
  enabledPaymentMethods,
  type PaymentMethod,
} from "@oww/shared"
import { PageLoading } from "@modules/components/page-loading"
import { useBridge } from "@modules/lib/use-bridge"
import { StepCheckout } from "@/components/checkout/step-checkout"
import { useWizardContext } from "@/components/checkout/wizard-context"
import { PaymentConfirmation } from "@/components/checkout/payment-confirmation"
import { AmberBox } from "@/components/checkout/terminal-payment-panel"
import { WebPaymentResult } from "@/components/checkout/web-payment-result"
import { CheckoutFinishBar } from "@/components/checkout/checkout-finish-bar"
import { useIsPhone } from "@/components/checkout/use-is-phone"
import { useShownEmail } from "@/components/checkout/use-shown-email"
import {
  firstOfNextMonth,
  paymentSlots,
  type PaymentChoice,
  type PaymentData,
} from "@/components/checkout/payment-methods"
import { paymentMethodConfig } from "@/lib/payment-config"
import "@/components/checkout/checkout-history-state"

export const Route = createFileRoute("/_wizard/checkout")({
  component: CheckoutRoute,
})

// Steps 3 and 4 (issues #750, #833) on one page: the summary with the
// payment buttons in its footer, the chosen method in place, and — once the commit closed the
// checkout — its confirmation. The wizard layout gates this route when no
// open checkout exists, except right after this session committed one.
function CheckoutRoute() {
  const ctx = useWizardContext()
  // Bezahlen names where the document goes; a badge session without a code
  // sees that address masked (ACC-10, #668).
  const shownEmail = useShownEmail()
  // On the way to Wallee's page step 3 stays as it is.
  if (ctx.webPayment && (ctx.webPayment.phase !== "starting" || ctx.webPayment.retry)) {
    return <WebPaymentResult payment={ctx.webPayment} />
  }
  if (ctx.terminal?.phase === "approved") {
    return (
      <TerminalDone
        amount={ctx.terminal.amount ?? 0}
        email={shownEmail(ctx.terminal.payerEmail)}
        reportFailed={ctx.terminal.reportFailed === true}
      />
    )
  }
  if (ctx.paymentData && ctx.paymentChoice) {
    return <CheckoutDone paymentData={ctx.paymentData} choice={ctx.paymentChoice} />
  }
  // Without it there is nothing to price, and nothing that could be paid.
  if (!ctx.openCheckout && (ctx.openCheckoutLoading || ctx.pendingCheckout)) {
    return <PageLoading />
  }
  // Reached with the browser's Back while somebody is only half filled in:
  // left out they would think they are paid for, and priced they'd be billed.
  if (ctx.rosterIncomplete && !ctx.submitting && !ctx.terminal) {
    return <BackToBesuch kiosk={ctx.kiosk} />
  }
  return <CheckoutOpen />
}

function BackToBesuch({ kiosk }: { kiosk: boolean }) {
  const navigate = useNavigate()
  useEffect(() => {
    void navigate({
      to: "/checkin",
      search: kiosk ? { kiosk: "" } : {},
      state: { rosterIncomplete: true },
      replace: true,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return <PageLoading />
}

function CheckoutOpen() {
  const navigate = useNavigate()
  const ctx = useWizardContext()
  const shownEmail = useShownEmail()
  const bridge = useBridge()
  // Set by /visit's "Zum Check Out" (see checkout-history-state.ts). Any
  // other arrival opens the Vereinsmitgliedschaft section (with its address
  // form); the id is harmless when no membership is present. CHK-31:
  // Nutzungsgebühren starts open when anyone has a discounted usage type,
  // so the confirmation box is in view. Decided once on arrival (the
  // section state is initial-only anyway).
  const fromVisit = useLocation({
    select: (l) => l.state.fromVisit === true,
  })
  const [initialOpenSections] = useState(() => [
    ...(fromVisit ? [] : ["mitgliedschaft"]),
    ...(ctx.persons.some((p) => p.usageType !== "regular") ? ["nutzung"] : []),
  ])

  // The QR bill is the fallback of last resort: it needs nothing beyond the
  // bill itself, so even an empty configured list leaves a way to pay.
  const configured = enabledPaymentMethods(
    paymentMethodConfig,
    ctx.kiosk ? "kiosk" : "web",
    { isMember: ctx.isMember },
  )
  // The terminal needs a kiosk build that drives a terminal; without
  // one (the web, an older kiosk, a kiosk with no terminal configured) it
  // would arm nothing.
  const hasTerminal =
    bridge.features.includes(PAYMENT_TERMINAL_FEATURE) && !!bridge.terminalPay
  // Wallee's page opens in the person's own browser, and the server refuses it
  // for a badge session (ADR-0056).
  const ownDevice = !ctx.kiosk && !bridge.available && !ctx.isTagIdentified
  const offered = configured.filter(
    (m) =>
      (m !== "wallee_terminal" || hasTerminal) &&
      (!PAYMENT_METHOD_INFO[m].ownDeviceOnly || ownDevice),
  )
  // The footer: the invoice, and paying now (#833).
  const methods: PaymentMethod[] = offered.length > 0 ? paymentSlots(offered) : ["rechnung"]

  const commit = async (choice: PaymentChoice) => {
    if (choice !== "raisenow") {
      await ctx.submitCheckout(choice === "free" ? undefined : choice)
      return
    }
    // The paylink needs the bill, so it is known only after the close. A
    // phone's popup blocker swallows a window opened after an await, so
    // open it now, inside the click, and point it at the paylink once the
    // close answers. The kiosk opens the paylink in its overlay (KIO-19),
    // which the bridge does for any window.open, gesture or not.
    const popup = bridge.available ? null : window.open("", "_blank")
    popup?.document.write("<p style='font-family:sans-serif'>TWINT wird geöffnet …</p>")
    popup?.document.close()
    const data = await ctx.submitCheckout("raisenow")
    if (!data?.paylinkUrl) {
      // A failed close keeps step 4 for a retry; a missing paylink leaves
      // the confirmation without one. Either way the blank window goes.
      popup?.close()
      return
    }
    if (popup) {
      popup.opener = null
      popup.location.href = data.paylinkUrl
    } else {
      window.open(data.paylinkUrl, "_blank", "noopener,noreferrer")
    }
  }

  return (
    <StepCheckout
      persons={ctx.feePersons}
      initialOpenSections={initialOpenSections}
      visitUsageType={ctx.visitUsageType}
      ownerUserId={ctx.identifiedUserRef?.id ?? null}
      tip={ctx.tip}
      setTip={ctx.setTip}
      items={ctx.items}
      config={ctx.pricingConfig}
      membershipCatalogId={ctx.membershipCatalogId}
      badgeCatalogId={ctx.badgeCatalogId}
      shownEmail={shownEmail}
      onPrimaryBillingChange={(updates) => {
        const primary = ctx.persons[0]
        if (primary) {
          ctx.personsDispatch({ type: "UPDATE_PERSON", id: primary.id, updates })
        }
      }}
      profileBillingAddress={ctx.identifiedUserDoc?.billingAddress ?? null}
      submitting={ctx.submitting}
      submitError={ctx.submitError}
      paymentMethods={methods}
      paymentChoice={ctx.paymentChoice}
      onPaymentChoiceChange={ctx.setPaymentChoice}
      onCommit={commit}
      terminal={ctx.terminal}
      onStartTerminal={() => void ctx.startTerminalPayment()}
      onAbortTerminal={ctx.abortTerminalPayment}
      onStartOnline={() => void ctx.startWebPayment()}
      startingOnline={ctx.webPayment?.phase === "starting"}
      onlineReady={ctx.webPaymentReady}
      onBack={() =>
        navigate({ to: "/visit", search: ctx.kiosk ? { kiosk: "" } : {} })
      }
    />
  )
}

function CheckoutDone({
  paymentData,
  choice,
}: {
  paymentData: PaymentData
  choice: PaymentChoice
}) {
  const ctx = useWizardContext()
  const navigate = useNavigate()
  const bridge = useBridge()
  const isPhone = useIsPhone()
  const shownEmail = useShownEmail()
  const [qrOpen, setQrOpen] = useState(false)
  // Unfolding the QR slip stops the kiosk countdown for good: someone is
  // scanning it, and folding it again must not restart the clock.
  const [qrHeld, setQrHeld] = useState(false)
  // The server names the method the bill is committed with — the first
  // one, should a retry have asked for another (#750). Its amount decides
  // a free visit: should its recompute land on CHF 0 where the page showed
  // more, the bill closed free (BIL-8).
  const amount = Number(paymentData.amount)
  const committed: PaymentChoice =
    choice === "free" || amount === 0 ? "free" : (paymentData.paymentMethod ?? choice)

  // At the kiosk the TWINT payment runs in the overlay (KIO-19), after the
  // commit. Counting down to a reset meanwhile would wipe the session under
  // the person paying, so the countdown waits for the overlay to report the
  // payment done; until then "Fertig" waits for a tap, and the idle watcher
  // still frees an abandoned kiosk.
  const awaitsOverlay = ctx.kiosk && committed === "raisenow"
  const [overlayDone, setOverlayDone] = useState(false)
  useEffect(() => {
    if (!awaitsOverlay) return
    return bridge.onPaymentConfirmed(() => setOverlayDone(true))
  }, [awaitsOverlay, bridge])

  const finish = async () => {
    if (ctx.kiosk) {
      // Hands the terminal to the next person: the strong wipe, same as
      // the kiosk chrome's "Neuer Checkout".
      await ctx.startOver()
    } else {
      navigate({ to: "/account/bills" })
    }
  }

  return (
    <div className="flex flex-col flex-1 gap-6">
      <PaymentConfirmation
        choice={committed}
        amount={amount}
        paymentData={paymentData}
        copy={{ email: shownEmail(paymentData.payerEmail), monthlyDate: firstOfNextMonth() }}
        ownDevice={!ctx.kiosk}
        isPhone={isPhone}
        qrOpen={qrOpen}
        onQrOpenChange={(open) => {
          setQrOpen(open)
          if (open) setQrHeld(true)
        }}
      />
      <div className="flex-1" />
      <CheckoutFinishBar
        kiosk={ctx.kiosk}
        signedIn={ctx.isAccountLoggedIn}
        holdCountdown={qrHeld || (awaitsOverlay && !overlayDone)}
        onFinish={() => void finish()}
      />
    </div>
  )
}

/**
 * The terminal approved the payment (ADR-0051). Its result only drives this
 * screen; Wallee's confirmation closes the checkout and mails the Quittung
 * within seconds, whether or not anyone still looks at it. Kiosk only, so
 * "Fertig" hands the kiosk to the next person after the countdown.
 */
function TerminalDone({
  amount,
  email,
  reportFailed,
}: {
  amount: number
  email: string
  reportFailed: boolean
}) {
  const ctx = useWizardContext()
  const isPhone = useIsPhone()
  return (
    <div className="flex flex-col flex-1 gap-6">
      <PaymentConfirmation
        choice="wallee_terminal"
        amount={amount}
        paymentData={null}
        copy={{ email, monthlyDate: firstOfNextMonth() }}
        ownDevice={!ctx.kiosk}
        isPhone={isPhone}
        qrOpen={false}
        onQrOpenChange={() => {}}
      />
      {reportFailed && (
        // The terminal took the money but the visit is still open (#812):
        // without the team it would be charged again.
        <div data-testid="terminal-report-failed">
          <AmberBox>
            Die Zahlung ist am Terminal durch, aber bei uns noch nicht verbucht. Bitte
            melde dich beim Team und bezahle diesen Besuch nicht nochmals.
          </AmberBox>
        </div>
      )}
      <div className="flex-1" />
      <CheckoutFinishBar
        kiosk={ctx.kiosk}
        signedIn={ctx.isAccountLoggedIn}
        // Long enough to read the warning: wait for a tap.
        holdCountdown={reportFailed}
        onFinish={() => void ctx.startOver()}
      />
    </div>
  )
}
