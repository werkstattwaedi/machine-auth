# Billing & Checkout Settlement (`BIL`)

Turns priced workshop activity (visits, materials, memberships, renewals) into legally valid Swiss financial documents (`Rechnung`, `Sammelrechnung`, `Beleg`, `Quittung`), settles or reconciles payment across own devices, the workshop kiosk, and admin, and preserves a 10-year accounting archive.

Every bill separates **how it is settled** (its committed payment method, which governs monthly aggregation and reconciliation) from **what document was issued** (frozen when issued, so historical numbering and titles never shift).

---

## 1. Hard Invariants (The Constitution)

- **`BIL-INV-1` (Settlement Trust):** A verified payment method settles a visit or open invoice *only* when the payment provider confirms payment directly to the server—never on a client call, terminal display, or browser redirect.
- **`BIL-INV-2` (Atomic Close-and-Bill):** Every closed checkout produces its bill in the same transaction; open, awaiting-payment, and self-cancelled empty visits never have a bill.
- **`BIL-INV-3` (No Double-Billing):** Monthly `Sammelrechnung` runs collect only visits explicitly committed to monthly billing—never zero-amount receipts or visits promised/settled via another channel—and each deferred visit enters at most one active `Sammelrechnung`.
- **`BIL-INV-4` (Snapshot Settlement & Carry-Over):** A verified payment settles the exact visit contents priced when that payment started. Billable machine usage or purchases added to an account's visit while payment is in flight move to their next open visit; other mid-payment discrepancies revert to the priced snapshot and alert operations.
- **`BIL-INV-5` (Ledger Immutability):** Issued documents, document numbers, and paid bills are immutable. Duplicate payments, amount mismatches, or post-settlement provider reversals never silently alter or un-pay a settled bill—they flag operations for manual refund or resolution.
- **`BIL-INV-6` (Cancellations & Revisions):** Users may self-cancel only their own empty open visit. Closed unpaid bills may be cancelled or corrected only by an admin (blocked while an online payment is actively in flight), preserving the cancelled original and issuing a linked revision (re-issuing any unpaid parent `Sammelrechnung`).
- **`BIL-INV-7` (Single Payer):** Every checkout bills and emails exclusively the primary account holder (or guest contact); accompanying persons appear as line items and are never billed or emailed directly.
- **`BIL-INV-8` (Zero-Amount Checkouts):** Zero-amount checkouts require no payment method and close immediately as settled `Beleg` receipts with no payment slip.
- **`BIL-INV-9` (Financial Retention):** Records tied to any billed, closed, awaiting-payment, or in-flight-payment visit—and accounts with unsettled financial obligations—are exempt from automated cleanup and erasure for their statutory retention windows.

---

## 2. State Lifecycles

### Checkout Lifecycle

```mermaid
flowchart LR
    Start(["Check-in / Purchase"]) --> Open["Open"]
    Open -- "Promise method or CHF 0" --> Closed(["Closed (mints Bill)"])
    Open -- "Payment approved (kiosk terminal or online)" --> Awaiting["AwaitingPayment"]
    Open -- "Provider confirms payment" --> Closed
    Awaiting -- "Provider confirms payment" --> Closed
    Open -. "Owner cancels (empty)" .-> VoidOpen["Cancelled (no Bill)"]
    Closed -. "Admin corrects (unpaid)" .-> Cancelled["Cancelled (+ new Closed)"]
```

### Bill Lifecycle

```mermaid
flowchart LR
    Mint(["Checkout Closed / Renewal"]) -- "Verified payment or CHF 0" --> PaidNow(["Paid (Quittung / Beleg)"])
    Mint -- "Sammelrechnung choice" --> Beleg["Queued Beleg"]
    Mint -- "QR-Rechnung / TWINT Paylink" --> Unpaid["Unpaid Bill"]
    Beleg -- "Monthly run" --> Sammel["Unpaid Sammelrechnung"]
    Unpaid -- "Bank/TWINT import, Online pay, Admin" --> PaidLater(["Paid"])
    Sammel -- "Bank import, Online pay, Admin" --> PaidLater
    Beleg -. "Admin correction" .-> Rev["Superseded (new revision)"]
    Unpaid -. "Admin correction" .-> Rev
    Sammel -. "Beleg corrected" .-> Rev
```

---

## 3. Policy Matrices

### Payment Choices & Resulting Documents

| Choice | When Paid | Where & Who | Settlement Proof | Document Issued | QR Slip | Outbound Mail |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Zero (`CHF 0`)** | Immediate | Anywhere (`total == 0`) | Automatic at close | `Beleg` (`BL-`) | No | Zero-due notice (if email known) |
| **Sammelrechnung** | Monthly | Own device & Kiosk · **Active members only** (excl. first-time membership purchase) | Monthly invoice paid via bank or online | `Beleg` (`BL-`), then monthly `Sammelrechnung` (`RE-`) | On Sammelrechnung only | Queued notice, then monthly invoice |
| **QR-Rechnung** | Afterwards | Own device & Kiosk · Everyone *(universal fallback)* | Bank statement import, online bill pay, or admin | `Rechnung` (`RE-`) | Yes | Payable invoice |
| **Kiosk Terminal** | During checkout | **Kiosk only** · Everyone | Server-verified provider confirmation | `Quittung` (`RE-`, with cardholder slip) | No | Payment receipt |
| **Online Payment** | During checkout *(or later on open invoices)* | **Own device only** · Everyone (open invoices only after bank statements cover the invoice date) | Server-verified provider capture | Visit: `Quittung` (`RE-`); Open invoice: keeps original document | No | Visit: Payment receipt; Open invoice: none |
| **TWINT Paylink** | During checkout | Own device & Kiosk (where enabled) · Everyone | Promise at click; settled via provider statement import | `Beleg` (`BL-`) | No | Unverified payment confirmation |

### Reconciliation & Corrections Policy

| Area | Policy |
| :--- | :--- |
| **Statement Import** | Matches incoming bank/provider statements by structured reference against all open and recent bills. Advances the bank-reconciled coverage date (unlocking online payment for older unpaid invoices so in-flight transfers aren't paid twice), skips non-verified already-paid bills, and flags duplicate transfers on already provider-verified bills (*Doppelt bezahlt*) for manual refund. |
| **Entitlement Timing** | Promise-based methods grant entitlements (membership, renewal year, badge) immediately upon commit; verified payments grant entitlements upon provider confirmation. |
| **Admin Corrections** | Allowed only on unpaid non-renewal bills without memberships/badges and with no active online payment attempt. Sends one consolidated email per top-level revised document. |

---

## 4. Verification Suite

- **Headless Correctness & Invariants (`fast-check` + integration):** Exercises races, timeouts, attempt/revision limits, webhook ordering/reversals, carry-over vs. snapshot-revert alerts, bank-coverage locks, and retention guards—asserting **`BIL-INV-1..9`**.
- **Frequent Visual Journeys (3–5 core human flows producing screen + PDF + email dossiers):**
  - `BIL-J1` (**Visitor · QR-Rechnung**): Own-device checkout → `Rechnung` PDF & mail.
  - `BIL-J2` (**Member · Sammelrechnung**): Member checkout (`Beleg`) → monthly `Sammelrechnung` PDF & mail.
  - `BIL-J3` (**Kiosk · Terminal Payment**): Kiosk card/TWINT tap → `Quittung` PDF & mail.
  - `BIL-J4` (**Own Device · Online Payment**): Pay visit online (`Quittung` PDF & mail) and pay a reconciled open `Rechnung` from `/account/bills`.
  - `BIL-J5` (**Admin · Correction & Bank Import**): Revise an unpaid visit (`-1` PDF & mail) and import a `camt.053` bank statement.

## 5. Open Product Questions

- **Paid-bill corrections & refunds:** Verified payments (`Quittung`) are born paid and currently cannot be corrected or refunded from Admin even after a provider reversal.
- **Partial bank payments:** Statement imports with an amount mismatch currently mark the bill fully paid with a warning.
- **Zero-amount renewals:** `CHF 0` renewal bills settle immediately at issue without sending a confirmation email.
