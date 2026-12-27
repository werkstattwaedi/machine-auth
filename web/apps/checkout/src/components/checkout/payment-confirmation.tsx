// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The payment frame once the checkout closed (issue #750; replaces the
 * completion dialog): an animated check with the status, a green box saying
 * what was sent where, and below it what the device may offer — the QR slip
 * behind a disclosure after a QR-Rechnung (desktop and kiosk, never a
 * phone) and the paylink again after TWINT in case its window didn't open.
 * The PDF download sits in the frame's footer, the same place for every
 * method (#790), and only on the person's own device (never the kiosk,
 * BIL-15).
 */

import { QRCodeSVG } from "qrcode.react"
import { ChevronDown, Download, ExternalLink, Loader2 } from "lucide-react"
import { BILL_DOCUMENT_INFO, documentFor, PAYMENT_METHOD_INFO } from "@oww/shared"
import { useFunctions } from "@modules/lib/firebase-context"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { rpcCallable } from "@modules/lib/rpc"
import { cn } from "@modules/lib/utils"
import {
  KASSE_EMAIL,
  PAYMENT_CHOICE_UI,
  SWISS_CROSS_SVG,
  type ChoiceCopyContext,
  type PaymentChoice,
  type PaymentData,
} from "./payment-methods"
import { ChoiceIcon, PaymentFrame } from "./payment-options"
import "./payment-confirmation.css"

/** How long the PDF link keeps asking while the PDF is still being made. */
const PDF_RETRY_DELAY_MS = 2_000
const PDF_MAX_ATTEMPTS = 15

/**
 * The status of a paid method when nothing could be mailed (#651). Not the
 * free visit's: its thanks would read odd next to "we couldn't send you
 * anything".
 */
const NO_RECIPIENT_STATUS = "Abgeschlossen"

interface PaymentConfirmationProps {
  choice: PaymentChoice
  /** The frame's total, headed "Zu bezahlen" while it is still due. */
  amount: number | null
  /**
   * The close's answer. Null after a payment Wallee confirms, at the terminal
   * or online: this screen never closed anything (ADR-0051, ADR-0056).
   */
  paymentData: PaymentData | null
  /** The bill for the PDF when there is no `paymentData`. */
  billId?: string | null
  copy: ChoiceCopyContext
  /** Instead of the choice's own, while its payment isn't final. */
  status?: string
  /** The person's own device: offers the PDF (BIL-15). */
  ownDevice: boolean
  /** Phone-width: no QR slip (nobody scans their own screen). */
  isPhone: boolean
  qrOpen: boolean
  onQrOpenChange: (open: boolean) => void
  /** Test seam: waits between PDF attempts. */
  sleep?: (ms: number) => Promise<void>
}

export function PaymentConfirmation({
  choice,
  amount,
  paymentData,
  billId = paymentData?.billId ?? null,
  copy,
  status,
  ownDevice,
  isPhone,
  qrOpen,
  onQrOpenChange,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: PaymentConfirmationProps) {
  const ui = PAYMENT_CHOICE_UI[choice]
  const confirmed = choice !== "free" && PAYMENT_METHOD_INFO[choice].confirmsPayment
  const box = ui.doneBox?.(copy) ?? null
  // A badge or signed-in account without an e-mail address gets no mail
  // (the server finds no recipient, #651): don't claim one was sent. A free
  // visit owes nothing, so its box says so instead of warning (CHK-23).
  const noRecipient = choice !== "free" && !copy.email.trim()
  const showQr = choice === "rechnung" && !isPhone

  return (
    <PaymentFrame
      amount={amount}
      // A confirmed payment is only shown here once it is approved. The others
      // are a promise: the invoice, or a paylink nobody tells us about.
      due={amount !== 0 && !confirmed}
      footer={
        ownDevice && billId ? (
          <PdfDownloadLink choice={choice} billId={billId} sleep={sleep} />
        ) : null
      }
    >
      <div className="flex flex-col gap-5" data-testid="payment-confirmation">
        <div className="flex items-center gap-4">
          <ChoiceIcon choice={choice} />
          <span className="font-heading font-semibold text-[17px] leading-tight flex-1 min-w-0">
            {ui.title}
          </span>
        </div>

        <div className="flex items-center gap-3" role="status">
          <AnimatedCheck />
          <span className="font-heading font-bold text-xl text-foreground">
            {status ?? (noRecipient ? NO_RECIPIENT_STATUS : ui.doneStatus)}
          </span>
        </div>

        {box && (
          <div className="rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 leading-relaxed break-words">
            {box}
          </div>
        )}

        {noRecipient && (
          <div
            data-testid="no-recipient"
            className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 leading-relaxed"
          >
            Wir haben keine E-Mail-Adresse von dir und konnten dir nichts schicken.
            Melde dich bei{" "}
            <a href={`mailto:${KASSE_EMAIL}`} className="font-semibold underline">
              {KASSE_EMAIL}
            </a>
            .
          </div>
        )}

        {ui.doneNote && (
          <p className="text-sm text-muted-foreground leading-relaxed">{ui.doneNote}</p>
        )}

        {choice === "raisenow" && paymentData?.paylinkUrl && (
          <a
            href={paymentData.paylinkUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start inline-flex items-center gap-1.5 text-sm font-bold text-cog-teal hover:text-cog-teal-dark"
          >
            <ExternalLink className="h-4 w-4" />
            TWINT-Zahlung nochmals öffnen
          </a>
        )}

        {showQr && (
          <div>
            <button
              type="button"
              aria-expanded={qrOpen}
              onClick={() => onQrOpenChange(!qrOpen)}
              className="inline-flex items-center gap-1.5 text-sm font-bold text-cog-teal hover:text-cog-teal-dark"
            >
              Gleich bezahlen? QR-Code anzeigen
              <ChevronDown
                className={cn("h-4 w-4 transition-transform", qrOpen && "rotate-180")}
              />
            </button>
            {qrOpen && paymentData && <QrSlip paymentData={paymentData} />}
          </div>
        )}
      </div>
    </PaymentFrame>
  )
}

function AnimatedCheck() {
  return (
    <svg
      width="32"
      height="32"
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden
      className="shrink-0 text-emerald-600"
    >
      <circle
        className="pc-check-circle"
        cx="14"
        cy="14"
        r="12"
        stroke="currentColor"
        strokeWidth="2"
        transform="rotate(-90 14 14)"
      />
      <path
        className="pc-check-tick"
        d="M8.5 14.5l3.5 3.5 7.5-8"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * "Rechnung als PDF herunterladen" — named after the document the choice
 * produces (CHK-25). The PDF is made after the commit, asynchronously, so
 * the first ask can find none yet (`failed-precondition`): keep asking for a
 * while with a spinner instead of failing.
 */
function PdfDownloadLink({
  choice,
  billId,
  sleep,
}: {
  choice: PaymentChoice
  billId: string
  sleep: (ms: number) => Promise<void>
}) {
  const functions = useFunctions()
  // ADR-0025: the hook owns the toast; it only fires once the retries ran out.
  const download = useAsyncMutation<string>({
    context: "checkout.downloadInvoice",
    errorMessage: "PDF konnte nicht geladen werden.",
  })

  const handleClick = () => {
    const getUrl = rpcCallable<{ billId: string }, { url: string }>(
      functions,
      "billingCall",
      "getInvoiceDownloadUrl",
    )
    void download
      .mutate(async () => {
        for (let attempt = 1; ; attempt++) {
          try {
            return (await getUrl({ billId })).data.url
          } catch (err) {
            const notYet =
              (err as { code?: string }).code === "functions/failed-precondition"
            if (!notYet || attempt >= PDF_MAX_ATTEMPTS) throw err
            await sleep(PDF_RETRY_DELAY_MS)
          }
        }
      })
      .then((url) => {
        // A synthetic anchor click, not window.open: after the awaits the
        // user gesture is gone and popup blockers would swallow a new
        // window. The signed URL is served as an attachment, so the page
        // stays where it is.
        const a = document.createElement("a")
        a.href = url
        a.rel = "noopener"
        a.target = "_self"
        document.body.appendChild(a)
        a.click()
        a.remove()
      })
      .catch(() => {
        // Hook already toasted + telemetered.
      })
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={download.loading}
      className="inline-flex items-center gap-1.5 text-sm font-bold text-cog-teal hover:text-cog-teal-dark disabled:opacity-70"
    >
      {download.loading ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <Download className="h-4 w-4" />
      )}
      {BILL_DOCUMENT_INFO[documentFor(choice)].label} als PDF herunterladen
    </button>
  )
}

function QrSlip({ paymentData }: { paymentData: PaymentData }) {
  return (
    <div className="mt-4 flex flex-col sm:flex-row gap-6">
      <div
        data-testid="payment-qr"
        className="shrink-0 rounded-md border border-border p-3 bg-white self-start"
      >
        <QRCodeSVG
          value={paymentData.qrBillPayload}
          size={180}
          level="M"
          imageSettings={{
            src: SWISS_CROSS_SVG,
            height: 34,
            width: 34,
            excavate: true,
          }}
        />
      </div>
      <div className="flex flex-col gap-4 text-sm min-w-0">
        <p className="text-muted-foreground">
          Scanne den QR-Code mit deiner E-Banking-App.
        </p>
        <div>
          <p className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
            Konto / Zahlbar an
          </p>
          <p className="font-mono">{paymentData.creditor.iban}</p>
          <p>{paymentData.creditor.name}</p>
          {paymentData.creditor.street && (
            <p className="text-muted-foreground">{paymentData.creditor.street}</p>
          )}
          <p className="text-muted-foreground">{paymentData.creditor.location}</p>
        </div>
        <div>
          <p className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
            Referenz
          </p>
          <p className="font-mono">{paymentData.reference}</p>
        </div>
      </div>
    </div>
  )
}
