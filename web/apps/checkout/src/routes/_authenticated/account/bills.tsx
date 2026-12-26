// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  BILL_DOCUMENT_INFO,
  approvedPayment,
  billDocumentOf,
  billOnlinePayability,
  enabledPaymentMethods,
  isCollectedBeleg,
  isOpenBill,
  type BillOnlinePayability,
} from "@oww/shared"
import { createFileRoute, useNavigate } from "@tanstack/react-router"
import { z } from "zod/v4/mini"
import { useAuth, type UserDoc } from "@modules/lib/auth"
import { useCollection, useDocument } from "@modules/lib/firestore"
import { where, orderBy } from "firebase/firestore"
import { rpcCallable } from "@modules/lib/rpc"
import {
  userRef,
  billsCollection,
  checkoutsCollection,
  membershipRef,
  paymentImportRef,
} from "@modules/lib/firestore-helpers"
import type { BillDoc, PaidVia } from "@modules/lib/firestore-entities"
import { useDb, useFunctions } from "@modules/lib/firebase-context"
import { formatDate, formatCHF, formatBillReference } from "@modules/lib/format"
import { PageLoading } from "@modules/components/page-loading"
import { EmptyState } from "@modules/components/empty-state"
import { QueryError } from "@modules/components/query-error"
import { Badge } from "@modules/components/ui/badge"
import { Button } from "@modules/components/ui/button"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { cn } from "@modules/lib/utils"
import { awaitingPaymentAmount } from "@modules/lib/awaiting-payment"
import { ChevronRight, FileText, Download, Loader2 } from "lucide-react"
import { useId, useMemo, useState, type ReactNode } from "react"
import { firstOfNextMonth, PAYMENT_APPROVED } from "@/components/checkout/payment-methods"
import { groupBills, workshopNames, type BillRow } from "@/lib/bill-groups"
import { ExplainedButton } from "@/components/explained-button"
import {
  useBillPayment,
  type BillPaymentPhase,
} from "@/components/account/use-bill-payment"
import { useFeatureFlags } from "@modules/hooks/use-feature-flags"
import { paymentMethodConfig } from "@/lib/payment-config"

const billsSearchSchema = z.object({
  /** Back from paying this bill on Wallee's page, whatever the result
   * (`billPaymentReturnPath`, ADR-0056). */
  paid: z.optional(z.string()),
})

export const Route = createFileRoute("/_authenticated/account/bills")({
  validateSearch: billsSearchSchema,
  component: BillsPage,
})

/** Null: "Bezahlt" says it all. */
const paidViaLabel: Record<PaidVia, string | null> = {
  free: null,
  raisenow: "TWINT",
  ebanking: "E-Banking",
  wallee_terminal: "Karte/TWINT",
  wallee_web: "Online",
}

type FilterKey = "all" | "open" | "paid"

const FILTERS: { key: FilterKey; label: string }[] = [
  { key: "all", label: "Alle" },
  { key: "open", label: "Offen" },
  { key: "paid", label: "Bezahlt" },
]

function BillsPage() {
  const { userDoc, userDocLoading } = useAuth()

  if (userDocLoading) return <PageLoading />
  if (!userDoc) {
    return (
      <EmptyState
        icon={FileText}
        title="Konto nicht gefunden"
        description="Dein Benutzerkonto konnte nicht geladen werden. Bitte melde dich erneut an."
      />
    )
  }

  return <BillsContent userDoc={userDoc} />
}

function BillsContent({ userDoc }: { userDoc: UserDoc }) {
  const db = useDb()
  const ref = userRef(db, userDoc.id)

  const {
    data: bills,
    loading: billsLoading,
    error: billsError,
  } = useCollection(
    billsCollection(db),
    where("userId", "==", ref),
    orderBy("created", "desc"),
  )
  // The visits behind the bills say what each was for; those approved
  // by Wallee but not confirmed yet (#812) have no bill to show.
  const {
    data: checkouts,
    loading: checkoutsLoading,
    error: checkoutsError,
  } = useCollection(
    checkoutsCollection(db),
    where("userId", "==", ref),
    where("status", "in", ["closed", "cancelled", "awaiting_payment"]),
  )
  // Only names a bill; without it the row falls back to the document's name.
  const { data: membership } = useDocument(
    userDoc.activeMembership ? membershipRef(db, userDoc.activeMembership) : null,
  )

  // Wallee's page opens in the person's own browser: never at the kiosk,
  // whose session the server refuses.
  const { sessionKind } = useAuth()
  const hasFeature = useFeatureFlags(userDoc.featureFlags)
  const offersOnline = (has: typeof hasFeature) =>
    enabledPaymentMethods(paymentMethodConfig, "web", { isMember: false, hasFeature: has })
      .includes("wallee_web") && sessionKind !== "tag"
  const paysOnline = offersOnline(hasFeature)
  const { data: paymentImport, loading: paymentImportLoading } = useDocument(
    // Whatever the flag says: it can change while the page is open, and
    // loading this only then would replace the page with the spinner.
    offersOnline(() => true) ? paymentImportRef(db) : null,
  )
  const reconciledUntilMs = paymentImport?.reconciledUntil?.toMillis() ?? null
  const { paid: returnedBillId } = Route.useSearch()
  const navigate = useNavigate()
  const online = useBillPayment({
    returnedBillId:
      bills.find((b) => b.id === returnedBillId && isOpenBill(b))?.id ?? null,
    dropReturn: async () => {
      if (!returnedBillId) return
      await navigate({ to: "/account/bills", search: {}, replace: true })
    },
  })

  const [filter, setFilter] = useState<FilterKey>("all")

  const { upcoming, groups } = useMemo(() => groupBills(bills), [bills])
  const checkoutById = useMemo(() => new Map(checkouts.map((c) => [c.id, c])), [checkouts])
  const awaiting = checkouts.filter((c) => c.status === "awaiting_payment")

  if (billsLoading || checkoutsLoading || paymentImportLoading) return <PageLoading />
  if (billsError || checkoutsError) return <QueryError context="bills" />

  const membershipCheckouts = new Set(membership?.paymentCheckouts?.map((c) => c.id))
  const titleOf = (bill: BillRow): string => {
    const document = billDocumentOf(bill)
    if (document === "sammelrechnung") return BILL_DOCUMENT_INFO.sammelrechnung.label
    if (bill.source === "membership-renewal") return "Mitgliedschaft"
    const visit = bill.checkouts[0]
    return (
      workshopNames(visit && checkoutById.get(visit.id)) ||
      (visit && membershipCheckouts.has(visit.id)
        ? "Mitgliedschaft"
        : BILL_DOCUMENT_INFO[document].label)
    )
  }

  const topLevel = groups.map((g) => g.bill)
  const openBills = topLevel.filter(isOpenBill)
  // Belege already on a Sammelrechnung are left out: it carries their amount.
  const currentYear = new Date().getFullYear()
  const yearBills = [...upcoming, ...topLevel].filter(
    (b) => !b.cancelledAt && toJsDate(b.created)?.getFullYear() === currentYear,
  )

  const shownGroups = groups.filter(({ bill }) => {
    if (filter === "open") return isOpenBill(bill)
    if (filter === "paid") return !!bill.paidAt
    return true
  })
  const showAll = filter === "all"
  const isEmpty = bills.length === 0 && awaiting.length === 0

  return (
    <div className="max-w-4xl mx-auto flex flex-col gap-6">
      <h1 className="font-heading font-bold text-3xl leading-tight">Rechnungen</h1>

      <div className="grid grid-cols-2 gap-3">
        <StatCard label="Offen" value={formatCHF(sumOf(openBills))} />
        <StatCard label={`${currentYear} gesamt`} value={formatCHF(sumOf(yearBills))} />
      </div>

      {isEmpty ? (
        <Panel>
          <EmptyState
            icon={FileText}
            title="Keine Rechnungen"
            description="Hier erscheinen deine Rechnungen."
          />
        </Panel>
      ) : (
        <>
          <div className="inline-flex self-start bg-muted/40 rounded-md p-[3px]">
            {FILTERS.map(({ key, label }) => (
              <FilterPill key={key} active={filter === key} onClick={() => setFilter(key)}>
                {label}
              </FilterPill>
            ))}
          </div>

          {showAll && upcoming.length > 0 && (
            <Panel testId="upcoming-sammelrechnung">
              <Row
                title="Nächste Sammelrechnung"
                // After the oldest Beleg's month: on the 1st, before the run,
                // that is today.
                details={[firstOfNextMonth(toJsDate(upcoming.at(-1)?.created) ?? undefined)]}
                amount={sumOf(upcoming)}
                belege={upcoming}
                titleOf={titleOf}
                defaultOpen
              />
            </Panel>
          )}

          {showAll && awaiting.length > 0 && (
            <Panel>
              {awaiting.map((c) => (
                <Row
                  key={c.id}
                  title={workshopNames(c) || "Besuch"}
                  details={[formatDate(approvedPayment(c)?.approval.reportedAt ?? c.created)]}
                  amount={awaitingPaymentAmount(c) ?? 0}
                  status={
                    <Badge variant="outline" data-testid="awaiting-payment">
                      Zahlung wird bestätigt
                    </Badge>
                  }
                />
              ))}
            </Panel>
          )}

          {shownGroups.length > 0 ? (
            <Panel testId="bills">
              {shownGroups.map(({ bill, belege }) => {
                const phase =
                  isOpenBill(bill) && online.payment?.billId === bill.id
                    ? online.payment.phase
                    : null
                return (
                  <Row
                    key={bill.id}
                    // One from before ADR-0052 that collected a single visit is
                    // stored as a plain Rechnung.
                    title={
                      belege.length > 0 ? BILL_DOCUMENT_INFO.sammelrechnung.label : titleOf(bill)
                    }
                    details={[formatDate(bill.created), formatBillReference(bill)]}
                    amount={bill.amount}
                    note={phase && PAYMENT_NOTE[phase]}
                    status={
                      <BillStatus
                        bill={bill}
                        payability={
                          paysOnline ? billOnlinePayability(bill, reconciledUntilMs) : "not-due"
                        }
                        phase={phase}
                        busy={online.payment?.phase === "starting"}
                        onPay={() => void online.pay(bill.id)}
                        onRecheck={() => void online.recheck(bill.id)}
                      />
                    }
                    belege={belege}
                    titleOf={titleOf}
                    action={bill.storagePath && <DownloadButton billId={bill.id} />}
                    muted={!!bill.cancelledAt}
                  />
                )
              })}
            </Panel>
          ) : (
            !showAll && (
              <div className="px-6 py-8 text-center text-sm text-muted-foreground">
                Keine Rechnungen in dieser Auswahl.
              </div>
            )
          )}
        </>
      )}
    </div>
  )
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-border bg-card shadow-xs px-5 py-4 flex flex-col gap-1">
      <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </span>
      <span className="font-heading font-bold text-[22px] sm:text-[26px] leading-tight tabular-nums">
        {value}
      </span>
    </div>
  )
}

function Panel({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div
      className="rounded-2xl border border-border bg-card shadow-xs overflow-hidden"
      data-testid={testId}
    >
      {children}
    </div>
  )
}

/** One line of the list; with Belege it unfolds. */
function Row({
  title,
  details,
  note,
  amount,
  status,
  belege = [],
  titleOf,
  action,
  muted = false,
  defaultOpen = false,
}: {
  title: string
  details: string[]
  /** What became of paying it online. */
  note?: PaymentNote | null
  amount: number
  status?: ReactNode
  belege?: BillRow[]
  titleOf?: (bill: BillRow) => string
  action?: ReactNode
  muted?: boolean
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const listId = useId()
  const foldable = belege.length > 0

  const label = (
    <span className="flex flex-col min-w-0">
      <span className="font-semibold">{title}</span>
      <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground tabular-nums">
        {details.map((d) => (
          <span key={d} className="whitespace-nowrap">
            {d}
          </span>
        ))}
      </span>
      {note && (
        <span
          role="status"
          className={cn("text-xs font-semibold", note.failed && "text-destructive")}
        >
          {note.text}
        </span>
      )}
    </span>
  )

  return (
    <div className={cn("border-t border-border first:border-t-0", muted && "opacity-60")}>
      <div className="flex items-center gap-3 px-4 sm:px-6 py-3 text-sm">
        {foldable ? (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-controls={listId}
            className="flex flex-1 min-w-0 items-start gap-2 text-left cursor-pointer"
          >
            <ChevronRight
              className={cn(
                "h-4 w-4 mt-0.5 shrink-0 text-cog-teal-dark transition-transform",
                open && "rotate-90",
              )}
            />
            {label}
          </button>
        ) : (
          <div className="flex flex-1 min-w-0">{label}</div>
        )}
        <div className="flex flex-col items-end gap-1 sm:flex-row-reverse sm:items-center sm:gap-4">
          <span className="font-semibold tabular-nums whitespace-nowrap sm:min-w-[96px] text-right">
            {formatCHF(amount)}
          </span>
          {status}
        </div>
        <div className="w-9 shrink-0">{action}</div>
      </div>
      {foldable && open && (
        <ul id={listId} className="mb-3 ml-6 sm:ml-8 border-l-2 border-border">
          {belege.map((beleg) => (
            <li
              key={beleg.id}
              className={cn(
                "flex items-center gap-3 pl-4 pr-4 sm:pr-6 py-1.5 text-sm",
                beleg.cancelledAt && "opacity-60",
              )}
            >
              <span className="flex flex-col flex-1 min-w-0">
                <span>{titleOf?.(beleg)}</span>
                <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground tabular-nums">
                  <span className="whitespace-nowrap">{formatDate(beleg.created)}</span>
                  <span className="whitespace-nowrap">{formatBillReference(beleg)}</span>
                </span>
              </span>
              {beleg.cancelledAt && <BillStatusBadge bill={beleg} />}
              <span className="tabular-nums whitespace-nowrap">{formatCHF(beleg.amount)}</span>
              <span className="w-9 shrink-0">
                {beleg.storagePath && <DownloadButton billId={beleg.id} />}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function FilterPill({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "px-3 py-1 rounded text-xs font-medium transition-colors",
        active
          ? "bg-background text-foreground shadow-xs"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  )
}

interface PaymentNote {
  text: string
  failed?: boolean
}

const PAYMENT_NOTE: Partial<Record<BillPaymentPhase, PaymentNote>> = {
  failed: { text: "Zahlung nicht abgeschlossen", failed: true },
  pending: { text: "Zahlung wird bestätigt" },
  unreachable: { text: "Zahlung konnte nicht geprüft werden" },
}

/** Why a due bill can't be paid online: it may already be paid without us
 * knowing, by bank transfer or by TWINT through RaiseNow (ADR-0056). */
const BLOCKED_REASON: Partial<Record<BillOnlinePayability, string>> = {
  "not-reconciled":
    "Neue Rechnungen sind erst nach dem nächsten Zahlungsabgleich online bezahlbar.",
  "twint-not-reconciled":
    "Noch nicht online bezahlbar: Vielleicht hast du schon mit TWINT bezahlt. Das müssen wir zuerst abgleichen.",
}

const PAY_BUTTON =
  "inline-flex h-10 items-center justify-center gap-2 rounded-[4px] bg-cog-teal px-3.5 text-sm font-bold text-white transition-colors hover:bg-cog-teal-dark disabled:opacity-50 disabled:cursor-not-allowed aria-disabled:cursor-not-allowed aria-disabled:bg-muted aria-disabled:text-muted-foreground"

/** A bill's status, or — while it is due and can be paid online — the way to
 * pay it and what became of that. */
function BillStatus({
  bill,
  payability,
  phase,
  busy,
  onPay,
  onRecheck,
}: {
  bill: BillRow
  payability: BillOnlinePayability
  phase: BillPaymentPhase | null
  /** A payment is on its way to Wallee's page. */
  busy: boolean
  onPay: () => void
  onRecheck: () => void
}) {
  // The server's word; the bill itself follows within moments.
  if (phase === "paid") return <PaidBadge via="wallee_web" />
  // Nothing left to do: the bill is paid once Wallee has the money.
  if (phase === "approved") return <Badge variant="outline">{PAYMENT_APPROVED}</Badge>
  if (phase === "checking") {
    return (
      <span role="status" className="inline-flex items-center gap-2 text-sm whitespace-nowrap">
        <Loader2 className="h-4 w-4 animate-spin text-cog-teal-dark" aria-hidden />
        Wird geprüft
      </span>
    )
  }
  const reference = formatBillReference(bill)
  if (phase === "pending" || phase === "unreachable") {
    return (
      <button
        type="button"
        className={PAY_BUTTON}
        aria-label={`Zahlung von ${reference} nochmals prüfen`}
        onClick={onRecheck}
      >
        Nochmals prüfen
      </button>
    )
  }
  if (payability === "not-due") return <BillStatusBadge bill={bill} />
  return (
    <ExplainedButton
      className={PAY_BUTTON}
      aria-label={`${reference} online bezahlen`}
      blockedReason={BLOCKED_REASON[payability] ?? null}
      align="end"
      disabled={busy}
      onClick={onPay}
    >
      {phase === "starting" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
      Bezahlen
    </ExplainedButton>
  )
}

function PaidBadge({ via }: { via: PaidVia | null | undefined }) {
  const label = via && paidViaLabel[via]
  return (
    <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100 border-transparent">
      Bezahlt
      {label ? ` (${label})` : ""}
    </Badge>
  )
}

/**
 * Status pill for a bill row. A Beleg for the Sammelrechnung is never
 * payable on its own (the monthly
 * aggregated invoice carries the QR slip), so it must NOT show the
 * "Offen"/"Bezahlt" payable-status badge. Render a neutral "Beleg" badge
 * instead. Issue #405.
 */
function BillStatusBadge({ bill }: { bill: BillDoc }) {
  if (bill.cancelledAt) {
    return (
      <Badge variant="outline" className="text-muted-foreground">
        Storniert
      </Badge>
    )
  }
  if (isCollectedBeleg(bill)) {
    return <Badge variant="secondary">Beleg</Badge>
  }
  if (bill.paidAt) return <PaidBadge via={bill.paidVia} />
  return <Badge variant="outline">Offen</Badge>
}

// ── helpers ──────────────────────────────────────────────────────────────

function sumOf(bills: BillDoc[]): number {
  return bills.reduce((sum, b) => sum + b.amount, 0)
}

/** Tolerant Timestamp-or-Date converter — fakes used in tests store plain
 *  Date instances, while live Firestore returns Timestamp. */
function toJsDate(
  value: Date | { toDate(): Date } | null | undefined,
): Date | null {
  if (!value) return null
  if (value instanceof Date) return value
  return value.toDate()
}

function DownloadButton({ billId }: { billId: string }) {
  const functions = useFunctions()
  const { sessionKind } = useAuth()
  // ADR-0025: hook owns the toast + telemetry. Caller must not add a
  // sibling try/catch with `toast.error`.
  const download = useAsyncMutation<void>({
    context: "bills.downloadInvoice",
    errorMessage: "PDF konnte nicht geladen werden.",
  })

  const handleDownload = () => {
    // useAsyncMutation re-throws on failure (ADR-0025). The hook already
    // toasted + telemetered, so we swallow at the click boundary to keep
    // the unhandled-rejection counter clean — there's no UI state to
    // advance after a failed download.
    void download
      .mutate(async () => {
        const getUrl = rpcCallable<{ billId: string }, { url: string }>(
          functions,
          "billingCall",
          "getInvoiceDownloadUrl",
        )
        const result = await getUrl({ billId })
        // Use a synthetic anchor click instead of window.open — after the
        // preceding await the user-gesture is gone and Chrome blocks popups.
        // The signed URL is served with Content-Disposition: attachment, so
        // the current tab never navigates.
        const a = document.createElement("a")
        a.href = result.data.url
        a.rel = "noopener"
        a.target = "_self"
        document.body.appendChild(a)
        a.click()
        a.remove()
      })
      .catch(() => {
        // see comment above
      })
  }

  // A kiosk session (always a tag session, elevated or not) never offers
  // the PDF: the shared machine must not keep invoices on its disk (BIL-15,
  // issue #418).
  if (sessionKind === "tag") return null

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={handleDownload}
      disabled={download.loading}
      aria-label="PDF herunterladen"
    >
      {download.loading ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <Download className="h-4 w-4" />
      )}
    </Button>
  )
}
