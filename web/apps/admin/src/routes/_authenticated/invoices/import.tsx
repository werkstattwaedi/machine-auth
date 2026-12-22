// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Kontoauszug abgleichen — upload a camt.053 bank export or a RaiseNow
// TWINT export (CSV), match the SCOR references against open invoices,
// review, then book all matched payments in one step (paidVia follows
// the upload's channel). Unmatched payments stay listed for manual
// handling.

import { createFileRoute, Link } from "@tanstack/react-router"
import { useMemo, useState } from "react"
import { orderBy, limit } from "firebase/firestore"
import { useCollection } from "@modules/lib/firestore"
import { useDb, useFunctions } from "@modules/lib/firebase-context"
import { billsCollection } from "@modules/lib/firestore-helpers"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import {
  bookBillsPaid,
  recordStatementImport,
  type MarkBillsPaidResult,
} from "@/lib/book-bills"
import type { RecordStatementImportResult } from "@oww/shared"
import { PageLoading } from "@modules/components/page-loading"
import { PageHeader } from "@/components/admin/page-header"
import { BulkBar } from "@/components/admin/bulk-bar"
import { StatCards } from "@/components/admin/stat-cards"
import {
  matchStatement,
  PAID_VIA_OF_STATEMENT,
  parseStatementFile,
  type MatchResult,
  type ParsedStatement,
} from "@/lib/camt"
import {
  formatBillReference,
  formatCHF,
  formatDate,
  formatInvoiceNumber,
} from "@modules/lib/format"

import { useLookup, resolveRef } from "@modules/lib/lookup"
import { Badge } from "@modules/components/ui/badge"
import { Button } from "@modules/components/ui/button"
import { Card } from "@modules/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@modules/components/ui/table"
import { Timestamp } from "firebase/firestore"
import { AlertTriangle, CheckCheck, FileUp, Loader2 } from "lucide-react"
import { toast } from "sonner"

export const Route = createFileRoute("/_authenticated/invoices/import")({
  component: StatementImportPage,
})

function StatementImportPage() {
  const db = useDb()
  const functions = useFunctions()
  const { users } = useLookup()
  const [fileName, setFileName] = useState<string | null>(null)
  const [parsed, setParsed] = useState<ParsedStatement | null>(null)
  const [parseError, setParseError] = useState<string | null>(null)
  // After booking, the live bills snapshot would recompute the match and
  // shift everything to "bereits bezahlt" — freeze the reviewed result so
  // the admin sees what was just booked.
  const [bookedResult, setBookedResult] = useState<MatchResult | null>(null)
  const booked = bookedResult != null

  // Match against the full recent bill window. Reference numbers are
  // sequential, so anything older than the last 1000 bills is long paid.
  const { data: bills, loading } = useCollection(
    billsCollection(db),
    orderBy("created", "desc"),
    limit(1000),
  )

  const book = useAsyncMutation<MarkBillsPaidResult>({
    context: "admin.statementImportBook",
    errorMessage: "Zahlungen konnten nicht gebucht werden",
  })
  const record = useAsyncMutation<RecordStatementImportResult>({
    context: "admin.statementImportRecord",
    errorMessage: "Der Abgleich konnte nicht abgeschlossen werden. Bitte nochmals versuchen.",
  })

  const liveResult: MatchResult | null = useMemo(() => {
    if (!parsed) return null
    const byId = new Map(bills.map((b) => [b.id, b]))
    return matchStatement(
      parsed.entries,
      bills.map((b) => {
        const successor = b.supersededByBillRef
          ? byId.get(b.supersededByBillRef.id)
          : undefined
        return {
          id: b.id,
          referenceNumber: b.referenceNumber,
          amount: b.amount ?? 0,
          paid: !!b.paidAt,
          paidVia: b.paidVia,
          cancelled: !!b.cancelledAt,
          supersededByReference: successor
            ? formatBillReference(successor)
            : null,
        }
      }),
      parsed.kind,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, bills])
  const result = bookedResult ?? liveResult

  const handleFile = async (file: File) => {
    setFileName(file.name)
    setParseError(null)
    setParsed(null)
    setBookedResult(null)
    try {
      const text = await file.text()
      setParsed(parseStatementFile(text))
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err))
    }
  }

  // A bank statement without a match still tells that nothing else was paid,
  // so it can be completed too.
  const periods = parsed?.periods ?? []
  const canBook = !!result && (result.matched.length > 0 || periods.length > 0)

  const handleBook = async () => {
    if (!result || !parsed || !canBook) return
    // The upload's channel decides the booked payment method: bank
    // exports book as e-banking, RaiseNow (TWINT) exports as raisenow.
    const paidVia = PAID_VIA_OF_STATEMENT[parsed.kind]
    try {
      if (result.matched.length > 0) {
        // Chunks past the server's per-call cap — a statement covering a
        // Sammelrechnung cycle can match 200+ invoices.
        const res = await book.mutate(() =>
          bookBillsPaid(
            functions,
            result.matched.map((m) => ({
              billId: m.bill.id,
              paidVia,
              paidAtMs: m.entry.bookingDateMs ?? undefined,
            })),
          ),
        )
        if (res.rejected.length > 0) {
          // Changed since the page matched them (cancelled, say): the live
          // match stays on screen and shows where each payment stands now.
          toast.warning(
            `${res.paid} Zahlungen gebucht, ${res.rejected.length} nicht möglich. Bitte prüfen.`,
          )
          return
        }
        toast.success(`${res.paid} Zahlungen gebucht.`)
      }
      if (periods.length > 0) {
        const { outcome, reconciledUntilMs } = await record.mutate(() =>
          recordStatementImport(functions, periods),
        )
        if (outcome === "gap" && reconciledUntilMs != null) {
          toast.warning(
            `Es fehlt ein früherer Kontoauszug. Lückenlos abgeglichen bis ${formatDate(
              Timestamp.fromMillis(reconciledUntilMs),
            )}. Importiere den fehlenden, danach diesen nochmals.`,
            { duration: Infinity, closeButton: true },
          )
        } else if (outcome === "other-account") {
          toast.warning("Der Auszug gehört nicht zum Konto auf unseren Rechnungen.")
        } else if (result.matched.length === 0) {
          toast.success("Abgleich abgeschlossen.")
        }
      } else if (parsed.kind === "camt") {
        toast.warning("Der Auszug nennt keinen Zeitraum. «Abgeglichen bis» bleibt unverändert.")
      }
    } catch {
      return
    }
    setBookedResult(result)
  }

  if (loading) return <PageLoading />

  const bookableAmount =
    result?.matched.reduce((s, m) => s + m.entry.amount, 0) ?? 0

  return (
    <div className="max-w-4xl space-y-4">
      <PageHeader
        title="Kontoauszug abgleichen"
        backTo="/invoices"
        backLabel="Zurück zu Rechnungen"
      />

      <Card className="p-4">
        <label className="flex items-center gap-3">
          <Button asChild variant="outline">
            <span>
              <FileUp className="mr-2 h-4 w-4" />
              Datei auswählen
            </span>
          </Button>
          <input
            type="file"
            accept=".xml,.csv,text/xml,application/xml,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              // Reset so re-selecting the SAME file (fixed in Excel and
              // saved) fires onChange again.
              e.target.value = ""
              if (f) void handleFile(f)
            }}
          />
          <span className="text-sm text-muted-foreground">
            {fileName ?? "Keine Datei gewählt"}
            {parsed &&
              ` · ${parsed.kind === "raisenow" ? "RaiseNow TWINT" : "Bank (camt.053)"}` +
                ` · ${parsed.entries.length} Zahlungen erkannt` +
                (parsed.toDateMs
                  ? ` · bis ${formatDate(Timestamp.fromMillis(parsed.toDateMs))}`
                  : "")}
          </span>
        </label>
        <p className="mt-2 text-xs text-muted-foreground">
          Bank-Export im camt.053-Format (XML) oder RaiseNow-TWINT-Export
          (CSV). Zugeordnete Zahlungen werden entsprechend als E-Banking
          bzw. TWINT verbucht.
        </p>
      </Card>

      {parseError && (
        <Card className="border-destructive p-4 text-sm text-destructive">
          {parseError}
        </Card>
      )}

      {result && (
        <>
          <StatCards
            cards={[
              {
                label: "Zugeordnet",
                value: result.matched.length,
                tone: "text-cog-teal-dark",
              },
              {
                label: "Nicht zuordenbar",
                value: result.unmatched.length,
                tone: result.unmatched.length ? "text-destructive" : undefined,
              },
              { label: "Bereits bezahlt", value: result.alreadyPaid.length },
              {
                label: "Doppelt bezahlt",
                value: result.paidTwice.length,
                tone: result.paidTwice.length ? "text-destructive" : undefined,
              },
              {
                label: "Storniert",
                value: result.cancelledBill.length,
                tone: result.cancelledBill.length ? "text-destructive" : undefined,
              },
            ]}
          />

          {canBook && !booked && (
            <BulkBar
              label={`${result.matched.length} zugeordnet · ${formatCHF(bookableAmount)}`}
            >
              <Button size="sm" onClick={handleBook} disabled={book.loading || record.loading}>
                {book.loading || record.loading ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <CheckCheck className="mr-2 h-4 w-4" />
                )}
                {result.matched.length > 0 ? "Zahlungen buchen" : "Abgleich abschliessen"}
              </Button>
            </BulkBar>
          )}

          {(result.matched.length > 0 || result.alreadyPaid.length > 0) && (
            <Card className="px-4 py-2">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Rechnung</TableHead>
                    <TableHead>Person</TableHead>
                    <TableHead>Valuta</TableHead>
                    <TableHead className="text-right">Betrag</TableHead>
                    <TableHead>Abgleich</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[...result.matched, ...result.alreadyPaid].map((m, i) => {
                    const bill = bills.find((b) => b.id === m.bill.id)
                    const alreadyPaid = m.bill.paid
                    return (
                      <TableRow key={`${m.bill.id}-${i}`}>
                        <TableCell className="font-mono text-xs">
                          {bill
                            ? formatBillReference(bill)
                            : m.bill.id}
                        </TableCell>
                        <TableCell>
                          {bill?.userId
                            ? resolveRef(users, bill.userId)
                            : (m.entry.debtorName ?? "–")}
                        </TableCell>
                        <TableCell className="tabular-nums">
                          {m.entry.bookingDateMs
                            ? formatDate(Timestamp.fromMillis(m.entry.bookingDateMs))
                            : "–"}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatCHF(m.entry.amount)}
                          {m.amountMismatch && (
                            <span
                              className="ml-1.5 inline-flex items-center text-oww-gold-dark"
                              title={`Rechnungsbetrag ${formatCHF(m.bill.amount)}`}
                            >
                              <AlertTriangle className="h-3.5 w-3.5" />
                            </span>
                          )}
                        </TableCell>
                        <TableCell>
                          {alreadyPaid ? (
                            <Badge variant="outline">bereits bezahlt</Badge>
                          ) : booked ? (
                            <Badge variant="secondary">gebucht</Badge>
                          ) : (
                            <Badge className="bg-cog-teal-light text-cog-teal-dark border-cog-teal/30">
                              zugeordnet
                            </Badge>
                          )}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </Card>
          )}

          {result.paidTwice.length > 0 && (
            <Card className="px-4 py-2" data-testid="paid-twice">
              <h3 className="px-2 pt-3 text-sm font-semibold text-destructive">
                Doppelt bezahlt — prüfen und rückerstatten
              </h3>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Einzahler</TableHead>
                    <TableHead>Rechnung</TableHead>
                    <TableHead>Valuta</TableHead>
                    <TableHead className="text-right">Betrag</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.paidTwice.map((m, i) => {
                    const bill = bills.find((b) => b.id === m.bill.id)
                    return (
                      <TableRow key={i}>
                        <TableCell>{m.entry.debtorName ?? "–"}</TableCell>
                        <TableCell className="font-mono text-xs">
                          <Link
                            to="/invoices/$billId"
                            params={{ billId: m.bill.id }}
                            className="underline"
                          >
                            {bill ? formatBillReference(bill) : m.bill.id}
                          </Link>
                        </TableCell>
                        <TableCell className="tabular-nums">
                          {m.entry.bookingDateMs
                            ? formatDate(Timestamp.fromMillis(m.entry.bookingDateMs))
                            : "–"}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatCHF(m.entry.amount)}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </Card>
          )}

          {result.cancelledBill.length > 0 && (
            <Card className="px-4 py-2">
              <h3 className="px-2 pt-3 text-sm font-semibold">
                Zahlungen auf stornierte Rechnungen — manuell buchen
              </h3>
              <p className="px-2 pb-1 text-xs text-muted-foreground">
                Die Person hat den alten Einzahlungsschein bezahlt. Auf die
                korrigierte Rechnung buchen oder rückerstatten.
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Einzahler</TableHead>
                    <TableHead>Stornierte Rechnung</TableHead>
                    <TableHead>Ersetzt durch</TableHead>
                    <TableHead className="text-right">Betrag</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.cancelledBill.map((m, i) => (
                    <TableRow key={i}>
                      <TableCell>{m.entry.debtorName ?? "–"}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {formatInvoiceNumber(m.bill.referenceNumber)}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {m.bill.supersededByReference ?? "–"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatCHF(m.entry.amount)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )}

          {result.unmatched.length > 0 && (
            <Card className="px-4 py-2">
              <h3 className="px-2 pt-3 text-sm font-semibold">
                Nicht zuordenbare Zahlungen — manuell prüfen
              </h3>

              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Einzahler</TableHead>
                    <TableHead>Valuta</TableHead>
                    <TableHead>Referenz</TableHead>
                    <TableHead className="text-right">Betrag</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.unmatched.map((e, i) => (
                    <TableRow key={i}>
                      <TableCell>{e.debtorName ?? "–"}</TableCell>
                      <TableCell className="tabular-nums">
                        {e.bookingDateMs
                          ? formatDate(Timestamp.fromMillis(e.bookingDateMs))
                          : "–"}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {e.reference ?? "— fehlt —"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {formatCHF(e.amount)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
