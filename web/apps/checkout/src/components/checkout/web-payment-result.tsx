// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Step 4 of a visit paid on Wallee's page (ADR-0056): what the server says
 * about the payment once the person is back. "Bezahlt" only on its word, and
 * only once Wallee has the money; until then it is approved.
 */

import { ArrowLeft, Loader2 } from "lucide-react"
import { useNavigate } from "@tanstack/react-router"
import { useDb } from "@modules/lib/firebase-context"
import { useDocument } from "@modules/lib/firestore"
import { checkoutRef } from "@modules/lib/firestore-helpers"
import { cn } from "@modules/lib/utils"
import { CheckoutFinishBar } from "./checkout-finish-bar"
import { PaymentConfirmation } from "./payment-confirmation"
import { firstOfNextMonth, PAYMENT_APPROVED } from "./payment-methods"
import { FOOTER_BUTTON, PaymentFrame } from "./payment-options"
import { PaymentElsewhere } from "./payment-elsewhere"
import { Cross, Spinner, Status } from "./terminal-payment-panel"
import { useIsPhone } from "./use-is-phone"
import type { WebPaymentState } from "./use-web-payment"
import { useWizardContext } from "./wizard-context"

export function WebPaymentResult({ payment }: { payment: WebPaymentState }) {
  const ctx = useWizardContext()
  switch (payment.phase) {
    case "paid":
    case "approved":
      return <Paid payment={payment} />
    case "elsewhere":
      return (
        <Page footer={<Finish />}>
          <PaymentElsewhere />
        </Page>
      )
    case "checking":
      return (
        <Page>
          <Frame payment={payment}>
            <Status testId="web-payment-checking" icon={<Spinner />}>
              Zahlung wird geprüft
            </Status>
          </Frame>
        </Page>
      )
    case "pending":
    case "unreachable":
      return (
        // Unreachable, an open visit may still be unpaid: nobody is told they
        // are done. Going back is safe: until Wallee can be asked, the server
        // neither charges nor closes a visit whose page was open lately.
        <Page
          footer={
            payment.phase === "pending" ? (
              <Finish />
            ) : ctx.checkoutId === payment.checkoutId ? (
              <BackToVisit />
            ) : ctx.isAccountLoggedIn ? (
              <Finish done={false} />
            ) : undefined
          }
        >
          <Frame payment={payment}>
            <Undecided payment={payment} onRecheck={ctx.recheckWebPayment} />
          </Frame>
        </Page>
      )
    case "failed":
    case "starting": {
      const starting = payment.phase === "starting"
      return (
        <Page footer={<BackToVisit disabled={starting} />}>
          <Frame payment={payment}>
            <div className="flex flex-col gap-4">
              <Status testId="web-payment-failed" icon={<Cross />}>
                Zahlung nicht abgeschlossen
              </Status>
              {ctx.hasFeature("walleeWeb") && (
                <PanelButton
                  onClick={() => void ctx.startWebPayment()}
                  disabled={starting || !ctx.webPaymentReady}
                  busy={starting}
                >
                  Nochmals versuchen
                </PanelButton>
              )}
            </div>
          </Frame>
        </Page>
      )
    }
  }
}

function Paid({ payment }: { payment: WebPaymentState }) {
  const db = useDb()
  const isPhone = useIsPhone()
  // Closed, the visit names its Quittung. An approved one closes under the
  // page, usually within seconds.
  const { data: checkout } = useDocument(
    payment.checkoutId ? checkoutRef(db, payment.checkoutId) : null,
  )
  const settled = payment.phase === "paid" || checkout?.status === "closed"
  return (
    <Page footer={<Finish />}>
      <PaymentConfirmation
        choice="wallee_web"
        status={settled ? undefined : PAYMENT_APPROVED}
        amount={payment.amount}
        paymentData={null}
        billId={checkout?.billRef?.id ?? null}
        copy={{ email: payment.payerEmail, monthlyDate: firstOfNextMonth() }}
        ownDevice
        isPhone={isPhone}
        qrOpen={false}
        onQrOpenChange={() => {}}
      />
    </Page>
  )
}

function Undecided({
  payment,
  onRecheck,
}: {
  payment: WebPaymentState
  onRecheck: () => void
}) {
  const pending = payment.phase === "pending"
  return (
    <div className="flex flex-col gap-4">
      {/* Still spinning when pending: once the webhook settles the visit, the
          page shows it by itself. */}
      <Status testId={`web-payment-${payment.phase}`} icon={pending ? <Spinner /> : undefined}>
        {pending ? "Zahlung wird bestätigt" : "Zahlung konnte nicht geprüft werden"}
      </Status>
      {pending && (
        <p className="text-sm leading-relaxed">
          Sobald sie bestätigt ist, kommt die Quittung per E-Mail
          {payment.payerEmail && (
            <>
              {" "}
              an <strong className="break-words">{payment.payerEmail}</strong>
            </>
          )}
          .
        </p>
      )}
      <PanelButton onClick={onRecheck}>Nochmals prüfen</PanelButton>
    </div>
  )
}

function Page({
  footer,
  children,
}: {
  footer?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col flex-1 gap-6">
      {children}
      <div className="flex-1" />
      {footer}
    </div>
  )
}

function Frame({
  payment,
  children,
}: {
  payment: WebPaymentState
  children: React.ReactNode
}) {
  return (
    <PaymentFrame amount={payment.amount} free={false}>
      {children}
    </PaymentFrame>
  )
}

function BackToVisit({ disabled = false }: { disabled?: boolean }) {
  const ctx = useWizardContext()
  return (
    <div className="sticky bottom-0 -mx-4 sm:-mx-6 px-4 sm:px-6 py-3 bg-background border-t border-border flex">
      <button
        type="button"
        onClick={ctx.clearWebPayment}
        disabled={disabled}
        className={cn(
          FOOTER_BUTTON,
          "gap-2 px-4 text-sm font-bold text-cog-teal border border-cog-teal bg-white hover:bg-cog-teal-light transition-colors disabled:opacity-50",
        )}
      >
        <ArrowLeft className="h-4 w-4" aria-hidden />
        Zurück
      </button>
    </div>
  )
}

function Finish({ done = true }: { done?: boolean }) {
  const ctx = useWizardContext()
  const navigate = useNavigate()
  return (
    <CheckoutFinishBar
      kiosk={false}
      signedIn={ctx.isAccountLoggedIn}
      holdCountdown={false}
      done={done}
      onFinish={() => void navigate({ to: "/account/bills" })}
    />
  )
}

function PanelButton({
  onClick,
  disabled,
  busy = false,
  children,
}: {
  onClick: () => void
  disabled?: boolean
  busy?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="self-start inline-flex items-center gap-2 px-5 py-2.5 text-sm font-bold text-white bg-cog-teal rounded-[3px] hover:bg-cog-teal-dark transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
    >
      {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
      {children}
    </button>
  )
}
