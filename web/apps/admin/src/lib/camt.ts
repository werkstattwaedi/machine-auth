// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  isPaymentMethod,
  PAYMENT_METHOD_INFO,
  type AdminPaidVia,
  type PaidVia,
  type StatementPeriod,
} from "@oww/shared"

/**
 * Client-side statement parsing + matching for the Rechnungen statement
 * import. Two upload formats resolve to the same shape:
 *
 *  - camt.053 XML (bank / QR-Rechnung) — payments arrive on the IBAN.
 *  - RaiseNow TWINT export (CSV) — the "Kreditor-Referenz" column carries
 *    the same reference.
 *
 * Our QR-bills carry SCOR references (ISO 11649, "RF.." — see
 * functions/src/invoice/scor_reference.ts), so an entry's creditor
 * reference resolves directly to a bill's `referenceNumber`.
 */

export interface StatementEntry {
  /** Credit amount in the statement currency. */
  amount: number
  currency: string
  /** Booking date (value date) as epoch ms, when present. */
  bookingDateMs: number | null
  /** Raw creditor reference (SCOR/QRR), whitespace-stripped. */
  reference: string | null
  /** Debtor name — helps manual matching of unmatched payments. */
  debtorName: string | null
}

/** Which channel the statement covers — determines the booked `paidVia`. */
export type StatementKind = "camt" | "raisenow"

/** What a statement's payments are booked as. */
export const PAID_VIA_OF_STATEMENT: Readonly<Record<StatementKind, AdminPaidVia>> = {
  camt: "ebanking",
  raisenow: "raisenow",
}

/** Statement-level metadata + credit entries. */
export interface ParsedStatement {
  kind: StatementKind
  entries: StatementEntry[]
  /** Statement period end ("abgeglichen bis"), when present. */
  toDateMs: number | null
  /** What a bank file covers; empty for a TWINT export, or if it doesn't say. */
  periods: StatementPeriod[]
}

/**
 * Parse a camt.053 XML document. Only CRDT (incoming) entries are
 * returned — debits can't pay our invoices. Throws on non-XML input.
 */
export function parseCamt053(xml: string): ParsedStatement {
  // The parsed document stays detached: DOMParser disables scripting and
  // resource loading, we never attach it to the page, and only plain
  // strings (textContent/attributes) leave this function — so uploaded
  // file content is never reinterpreted as live HTML (CodeQL
  // js/xss-through-dom flags parseFromString regardless).
  const doc = new DOMParser().parseFromString(xml, "application/xml")
  if (doc.querySelector("parsererror")) {
    throw new Error("Datei ist kein gültiges camt.053-XML.")
  }
  const entries: StatementEntry[] = []
  for (const ntry of byLocal(doc, "Ntry")) {
    const cdtDbt = byLocal(ntry, "CdtDbtInd")[0]?.textContent?.trim()
    if (cdtDbt !== "CRDT") continue
    const amtEl = byLocal(ntry, "Amt")[0]
    const amount = parseFloat(amtEl?.textContent ?? "")
    if (!Number.isFinite(amount)) continue
    const currency = amtEl?.getAttribute("Ccy") ?? "CHF"
    const bookgDt = byLocal(ntry, "BookgDt")[0]
    const dateText = bookgDt
      ? byLocal(bookgDt, "Dt")[0]?.textContent?.trim() ??
        byLocal(bookgDt, "DtTm")[0]?.textContent?.trim()
      : undefined
    const bookingDateMs = dateText ? Date.parse(dateText) : NaN

    // A statement entry may batch several transactions; emit one entry
    // per TxDtls when present so each payment matches its own bill.
    const txDetails = byLocal(ntry, "TxDtls")
    const scopes = txDetails.length > 0 ? txDetails : [ntry]
    for (const scope of scopes) {
      const ref =
        byLocal(scope, "CdtrRefInf")[0] &&
        byLocal(byLocal(scope, "CdtrRefInf")[0], "Ref")[0]?.textContent
      const txAmtEl =
        txDetails.length > 0 ? byLocal(scope, "Amt")[0] ?? amtEl : amtEl
      const txAmount = parseFloat(txAmtEl?.textContent ?? "")
      const dbtr = byLocal(scope, "Dbtr")[0]
      const debtorName = dbtr
        ? (byLocal(dbtr, "Nm")[0]?.textContent?.trim() ?? null)
        : null
      entries.push({
        amount: Number.isFinite(txAmount) ? txAmount : amount,
        currency,
        bookingDateMs: Number.isFinite(bookingDateMs) ? bookingDateMs : null,
        reference: ref ? ref.replace(/\s+/g, "") : null,
        debtorName,
      })
    }
  }


  const periods = statementPeriods(doc)
  return {
    kind: "camt",
    entries,
    periods,
    toDateMs: periods.length > 0 ? Math.max(...periods.map((p) => p.untilMs)) : null,
  }
}

// Tag names are namespaced (urn:iso:std:iso:20022...); match on local name
// so any camt.053 flavor parses.
function byLocal(root: Element | Document, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", name))
}

/**
 * What each statement in the file covers. One that doesn't say is left out.
 * A statement drawn before its period ended can't hold that day's later
 * payments, so it counts to the end of the day before.
 */
function statementPeriods(doc: Document): StatementPeriod[] {
  const time = (root: Element | undefined, name: string): number => {
    const text = root && byLocal(root, name)[0]?.textContent?.trim()
    return text ? Date.parse(text) : NaN
  }
  const fileCreated = time(byLocal(doc, "GrpHdr")[0], "CreDtTm")
  return byLocal(doc, "Stmt").flatMap((stmt) => {
    const period = byLocal(stmt, "FrToDt")[0]
    const fromMs = time(period, "FrDtTm")
    let untilMs = time(period, "ToDtTm")
    const ownCreated = time(stmt, "CreDtTm")
    const created = Number.isNaN(ownCreated) ? fileCreated : ownCreated
    if (created < untilMs) untilMs = new Date(created).setHours(0, 0, 0, 0) - 1
    if (!(fromMs <= untilMs)) return []
    const account = byLocal(stmt, "Acct")[0]
    const iban = account && byLocal(account, "IBAN")[0]?.textContent?.replace(/\s/g, "")
    return [{ iban: iban || null, fromMs, untilMs }]
  })
}

/**
 * Parse a RaiseNow TWINT export (CSV). Columns are matched by header
 * text, not position — RaiseNow adds/reorders columns between exports.
 * Only `succeeded` payments are returned; the "Kreditor-Referenz" column
 * carries our SCOR reference. "Abgeglichen bis" is the newest payment's
 * creation time (the export has no explicit period).
 */
export function parseRaiseNowCsv(csv: string): ParsedStatement {
  const rows = parseCsv(csv)
  if (rows.length < 2) {
    throw new Error("TWINT-Export enthält keine Zahlungen.")
  }
  const header = rows[0].map((h) => h.trim())
  const col = (name: string) => header.indexOf(name)
  const statusCol = col("Status")
  const referenceCol = col("Kreditor-Referenz")
  const amountCol = col("Betrag")
  if (statusCol < 0 || referenceCol < 0 || amountCol < 0) {
    throw new Error(
      "Datei ist kein RaiseNow-TWINT-Export (Spalten Status / Kreditor-Referenz / Betrag fehlen).",
    )
  }
  const createdCol = col("Erstellt")
  const firstNameCol = col("Vorname")
  const lastNameCol = col("Nachname")
  const nameCol = col("Name")

  const entries: StatementEntry[] = []
  let latestMs: number | null = null
  for (const row of rows.slice(1)) {
    if (row.every((cell) => cell.trim() === "")) continue
    if (row[statusCol]?.trim().toLowerCase() !== "succeeded") continue
    const amount = parseFloat(row[amountCol]?.replace(/'/g, "") ?? "")
    if (!Number.isFinite(amount)) continue
    const reference = row[referenceCol]?.replace(/\s+/g, "") || null
    const bookingDateMs = createdCol >= 0 ? parseRaiseNowDate(row[createdCol]) : null
    const debtorName =
      [row[firstNameCol], row[lastNameCol]]
        .filter((part) => part && part.trim())
        .join(" ")
        .trim() ||
      (nameCol >= 0 ? row[nameCol]?.trim() : "") ||
      null
    if (bookingDateMs != null && (latestMs == null || bookingDateMs > latestMs)) {
      latestMs = bookingDateMs
    }
    entries.push({
      amount,
      currency: "CHF",
      bookingDateMs,
      reference,
      debtorName,
    })
  }
  return { kind: "raisenow", entries, toDateMs: latestMs, periods: [] }
}

/** RaiseNow "Erstellt" format: `07/05/2026 10:14:26 PM` (MM/DD/YYYY, 12h). */
function parseRaiseNowDate(raw: string | undefined): number | null {
  if (!raw) return null
  const m = raw
    .trim()
    .match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2})(?::(\d{2}))? ?(AM|PM)?)?$/i)
  if (!m) return null
  const [, month, day, year, hour, minute, second, meridiem] = m
  let h = Number(hour ?? 0)
  if (meridiem?.toUpperCase() === "PM" && h < 12) h += 12
  if (meridiem?.toUpperCase() === "AM" && h === 12) h = 0
  const ms = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    h,
    Number(minute ?? 0),
    Number(second ?? 0),
  ).getTime()
  return Number.isFinite(ms) ? ms : null
}

/** Minimal RFC-4180 CSV parser (quoted fields, embedded commas/newlines). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ""
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ",") {
      row.push(field)
      field = ""
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(field)
      field = ""
      rows.push(row)
      row = []
    } else {
      field += ch
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/**
 * Dispatch on file content: XML → camt.053, otherwise a RaiseNow TWINT
 * CSV. Throws a German message when neither format matches.
 */
export function parseStatementFile(text: string): ParsedStatement {
  if (text.trimStart().startsWith("<")) return parseCamt053(text)
  return parseRaiseNowCsv(text)
}

/**
 * Resolve a SCOR creditor reference to our sequential bill
 * `referenceNumber`. Returns null for non-SCOR or checksum-invalid refs
 * (e.g. QRR references from unrelated payments).
 */
export function referenceNumberFromScor(reference: string): number | null {
  const ref = reference.replace(/\s+/g, "").toUpperCase()
  if (!/^RF\d{2}\d{1,21}$/.test(ref)) return null
  // ISO 11649 checksum: move "RFxx" to the end, letters → numbers
  // (A=10 … Z=35), then mod 97 must equal 1.
  const rearranged = ref.slice(4) + ref.slice(0, 4)
  const numeric = rearranged.replace(/[A-Z]/g, (c) =>
    String(c.charCodeAt(0) - 55),
  )
  let mod = 0
  for (const digit of numeric) {
    mod = (mod * 10 + Number(digit)) % 97
  }
  if (mod !== 1) return null
  const payload = ref.slice(4)
  const n = parseInt(payload, 10)
  return Number.isFinite(n) ? n : null
}

/**
 * Bill numbers a statement payload may refer to (ADR-0042). Stored numbers
 * are `base × 10 + revision digit`; slips printed before the one-off ×10
 * migration carry the bare base as payload. The exact number is tried
 * first, then the legacy reading — the migration asserted that no legacy
 * payload can collide with a migrated number, so the fallback is
 * unambiguous.
 */
export function referenceNumberCandidates(reference: string): number[] {
  const n = referenceNumberFromScor(reference)
  if (n == null) return []
  return n === 0 ? [n] : [n, n * 10]
}

export interface MatchableBill {
  id: string
  referenceNumber: number
  amount: number
  paid: boolean
  /** How a paid bill's money came; missing on old ones. */
  paidVia?: PaidVia | null
  /** Voided by an admin (ADR-0042); a payment on it needs manual booking. */
  cancelled?: boolean
  /** Display reference of the corrected re-issue, when one exists. */
  supersededByReference?: string | null
}

export interface StatementMatch {
  entry: StatementEntry
  bill: MatchableBill
  /** Statement amount differs from the bill amount (partial payment etc.). */
  amountMismatch: boolean
}

export interface MatchResult {
  /** Payments matched to a currently unpaid invoice — bookable. */
  matched: StatementMatch[]
  /** Payments whose bill is already marked paid (re-imported statement). */
  alreadyPaid: StatementMatch[]
  /**
   * Payments on a bill Wallee confirmed as paid: paid twice, to be refunded. Wallee's side can't alert this
   * when its payment was first (ADR-0056), so the import is where it shows.
   */
  paidTwice: StatementMatch[]
  /**
   * Payments needing manual handling: no usable/known reference, or a
   * second payment referencing a bill already matched by an earlier
   * entry (double payment — booking it would silently vanish).
   */
  unmatched: StatementEntry[]
  /**
   * Payments on a bill an admin has cancelled (ADR-0042) — the customer
   * paid the old slip. Never booked automatically; the treasurer books it
   * on the corrected re-issue (`bill.supersededByReference`) or refunds.
   */
  cancelledBill: StatementMatch[]
}

export function matchStatement(
  entries: StatementEntry[],
  bills: MatchableBill[],
): MatchResult {
  const byReference = new Map(bills.map((b) => [b.referenceNumber, b]))
  const matchedBillIds = new Set<string>()
  const result: MatchResult = {
    matched: [],
    alreadyPaid: [],
    paidTwice: [],
    unmatched: [],
    cancelledBill: [],
  }
  for (const entry of entries) {
    const candidates = entry.reference
      ? referenceNumberCandidates(entry.reference)
      : []
    const bill = candidates
      .map((n) => byReference.get(n))
      .find((b) => b !== undefined)
    if (!bill) {
      result.unmatched.push(entry)
      continue
    }
    const match: StatementMatch = {
      entry,
      bill,
      amountMismatch: Math.abs(entry.amount - bill.amount) > 0.005,
    }
    if (bill.cancelled) {
      result.cancelledBill.push(match)
    } else if (bill.paid) {
      // Only a channel Wallee confirmed proves this is other money. The rest
      // can be picked by hand, so a difference may just be a wrong pick.
      const verified =
        isPaymentMethod(bill.paidVia) && PAYMENT_METHOD_INFO[bill.paidVia].confirmsPayment
      ;(verified ? result.paidTwice : result.alreadyPaid).push(match)
    } else if (matchedBillIds.has(bill.id)) {
      // Same invoice paid twice within one statement: only the first
      // payment books; surface the duplicate for the treasurer instead
      // of letting the server silently skip it as alreadyPaid.
      result.unmatched.push(entry)
    } else {
      matchedBillIds.add(bill.id)
      result.matched.push(match)
    }
  }
  return result
}
