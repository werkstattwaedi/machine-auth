# Online payment with Wallee, replacing RaiseNow (draft)

Status: **draft for discussion**, 2026-12-22. UI mockup: `wallee-online/prototype.src.html` (build with `python3 wallee-online/build.py out.html`).

## Goal

- On a person's own device, "TWINT (RaiseNow)" becomes "Online bezahlen" (TWINT or card) through Wallee.
- RaiseNow is removed completely.
- Paying by QR-Rechnung or Sammelrechnung stays as it is.
- An older open bill can be paid online.

## Decided (Mike, 2026-12-22)

| Topic | Decision |
|---|---|
| TWINT or card | Chosen on Wallee's page. "Online bezahlen" on step 3 goes straight there. |
| RaiseNow | Remove everything, including the admin import. No other installation needs it. |
| Which open bills can be paid online | Only bills the last payment import has covered. This includes old, still open RaiseNow bills. |
| Membership page | Shows no bills. |
| Mail when an open bill is paid online | None. |
| Testing | A separate Wallee test space, created by Mike. The staging terminal moves there later (Wallee has to do that). Until staging itself moves, 5-Rappen payments are fine. |
| Account pages | "Nutzungsverlauf" becomes one page, "Rechnungen". No separate list of visits: every completed visit has a bill or Beleg. |
| Sammelrechnung | Unfolds into its Belege. |

## How Wallee's web payment works

1. The server creates a transaction (amount, line items, our reference, `successUrl`, `failedUrl`) and asks for its payment page URL.
2. The browser goes to that page; the person pays there and is sent back to `successUrl` or `failedUrl`.
3. Wallee sends the same signed `Transaction` webhook we already receive for the terminal.

We use the **payment page (redirect)**: no third-party script in our app and no CSP change. Lightbox and iframe gain nothing for TWINT, which Wallee lists as "offsite" (collected on the processor's page). Payment links are out: the buyer can change the request.

Sources: the wallee SDK 7.0.0 types in our tree, and the docs of PostFinance Checkout (the same platform under another name), because wallee's own pages for these modes refused automated reading.

## Design

### A visit
Same principle as the terminal (ADR-0051): **the checkout stays open until Wallee confirms**, and only Wallee's word closes it.

- New method id `wallee_web` (`confirmsPayment: true`, so the document is a Quittung).
- A priced attempt is stored on the open checkout, as in `prepareTerminalPayment`, plus the Wallee transaction id. The answer carries the payment page URL.
- Settlement reuses `settleTransaction`: snapshot restore, double-charge and mismatch alerts, idempotency.
- **Three ways to settle:** the person's return (the server re-reads the transaction by its stored id), the webhook, and the nightly reconcile. `successUrl` itself is never trusted.
- No `awaiting_payment` report is needed: unlike the terminal, we know the transaction id from the start.
- Step 4 appears only after the return: checking, paid, not completed ("Nochmals versuchen"), or not yet confirmed.

### An open bill
- **Rule:** payable online when the bill is the person's own, unpaid, not cancelled, not a Beleg waiting for the Sammelrechnung, and **created before the end of the last imported bank statement** (`reconciledUntil`).
  - Why: a newer bill may already be paid by bank transfer without us knowing.
  - A newer bill shows the button disabled, with the reason in a tooltip.
- **`reconciledUntil` doesn't exist yet.** The import page reads the statement's end date (`toDateMs` in `camt.ts`) and only displays it. It must be stored:
  - written by the server when an admin completes an import, never moved backwards;
  - also when a statement matches no bill: today the "buchen" button only appears with at least one match;
  - a statement without an end date doesn't move it.
- `prepareBillPayment(billId)` checks the rule on the server and creates the transaction. Reference `{P|S}-bill-{billId}-{n}`.
- Settling sets `paidAt`, `paidVia: "wallee_web"` and the transaction id. `paymentMethod` and `document` stay as committed (ADR-0052).
- The person returns to "Rechnungen"; the result shows in the bill's row.
- Not booked by the import: payments without a readable reference, and payments on a cancelled bill. They are listed for manual booking, and until then their bill would look payable online.
- Remaining risk: someone pays by bank *after* the import and then also online. That raises a double-payment alert and is refunded by hand.

### The "Rechnungen" page
- **Rows:** what it was for first (workshops of the visit, "Mitgliedschaft", "Sammelrechnung"), then date and number.
- **Sammelrechnung:** folded by default; unfolds into its Belege with date, workshops and amount. The link exists (`aggregatedIntoBillRef` on the Beleg).
- **"Nächste Sammelrechnung":** Belege not collected yet, grouped at the top with their sum and the date. Not payable and not part of "Offen", as today.
- **Terminal payment without a bill yet** (`awaiting_payment`): a row at the top, "Zahlung wird bestätigt".
- **Filters** (Alle / Offen / Bezahlt) act on the whole group. "Nächste Sammelrechnung" shows under "Alle" only.
- **Cancelled bills** stay listed as "Storniert"; a corrected Sammelrechnung groups the Belege that point to it.
- The workshops come from the visit (`workshopsVisited`), which the page already loads.
- Dropped: visit duration and the "Letzter Besuch" tile. This also removes a flaw: a membership renewal creates an internal closed checkout, which the visit list would show as a visit.
- `/account/usage` redirects to the new address.

### What needs care
- **The redirect reloads our app.** The tip/donation lives only in page memory (`wizard-context.tsx`), so a failed payment would come back without it. Restore it from the stored attempt.
- **Return in another browser.** After TWINT, a phone may open the return address in a different browser with no session. The return page must then still say something sensible, without personal data.
- **Coming back to an unfinished payment.** An aborted TWINT payment stays `PROCESSING` at Wallee until it times out, and the API has no way to cancel it. Refusing a new attempt would lock the person out for up to 30 minutes. Instead, before each attempt ask Wallee about the previous one:
  - paid: settle it;
  - unfinished, same content and amount: **send the person back to the same payment page**, which works and can't charge twice;
  - failed or cancelled: new transaction;
  - unfinished, but the visit changed or the person now picks the invoice: go ahead. The old page stays payable until it times out; if it is paid after all, the double-charge alert covers it.
- **The settlement code accepts only the A35 today** (`userInterfaceType == TERMINAL` and our terminal id). Web payments need their own check: the transaction id must equal the one stored on the attempt.
- **Reconcile** searches terminal payments only; extend it to payment page transactions.
- **Paid visits can't be corrected** (ADR-0042 refuses paid bills). With online payment this affects many more visits, so #803 (refund through the API) gets more urgent.

## Test space

- Space, application user and key are already configured per environment, so moving staging is a config, secret and webhook change.
- The config holds **one** space per environment. Staging's terminal and online payments therefore move together. Until the terminal moves, staging stays in the shared space and pays 5 Rappen; the `S` prefix keeps those apart from production.
- The test space has a test processor. Active: credit/debit card, PostFinance Card, TWINT, PostFinance Pay. Staging's existing application user and key have admin rights there.
- The API lists a Mastercard connector but none for Visa. The regular space has both.
- Not set up yet: the webhook (`scripts/wallee-webhook-setup.ts`).
- **Production must refuse any transaction authorized in Wallee's `TEST` environment** and create its transactions with `FORCE_PRODUCTION_ENVIRONMENT`. In the regular space, a simulated TWINT payment ("Erfolg simulieren" on a normal phone) ended `FULFILL` like a real one. The field to check is `authorizationEnvironment`; `environment` said `LIVE` even for test payments.

Ask Wallee support for: the move of the staging terminal to this space.

## Removing RaiseNow

Stored data still says `raisenow`, and bill code looks the method up in the method table, so removing the entry without migrating would break those bills. Order:

1. Go live with `wallee_web`; nobody can start a RaiseNow payment any more.
2. **Last RaiseNow import**, after the last payments have arrived. Without it, bills already paid by TWINT look open and would be offered for payment again.
3. Migrate stored values (dry run first, then a check that none are left):
   - `paymentMethod: raisenow` → `rechnung` on bills and checkouts. The document and number stay as printed.
   - `paidVia: raisenow` → `twint`, a neutral label for how the money came. BigQuery already uses this word for older rows; its history isn't rewritten.
4. Remove the code: paylink builder and config, kiosk overlay handling for `raisenow.io`, TWINT button, method and default lists, admin import and booking option.

The privacy and stats tests carry `raisenow` fixtures and change with step 4. A kiosk without a working terminal then offers only the invoice.

## Spike results (test space, 2026-12-22, desktop browser, simulated payments)

| Case | What happens | State |
|---|---|---|
| TWINT paid | Back to `successUrl` | `FULFILL` |
| Card paid | Back to `successUrl` | `FULFILL`; about 3 s from confirming to final |
| TWINT failed or aborted | Stays on Wallee's page, with a message and the methods to choose again | `PROCESSING` |
| Second try after a failed TWINT | Works on the same transaction | `FULFILL` |
| Card failed ("Zahlung fehlschlagen") | Back to `failedUrl` | `FAILED`, final |
| "Transaktion stornieren" | Back to `failedUrl` | `FAILED`, final |
| Abandoned at any point | Nothing; Wallee times it out | `FAILED`, up to 7 min after the 30-minute timeout |
| Page opened again when paid / cancelled | Forwards to `successUrl` / `failedUrl` | unchanged |
| Page opened again when unfinished | Continues where it was | unchanged |

- Approved payments complete by themselves with `COMPLETE_IMMEDIATELY`.
- Partial and full refunds through the API work for TWINT and card (#803). The transaction stays `FULFILL`; `refundedAmount` shows the refund.
- The authorization timeout is 30 minutes after creation. In the regular space it moved to 4 hours once a TWINT payment had started, so go by the transaction's state, never by our own clock.
- A card payment can still be `AUTHORIZED` when the person returns. The return page must wait briefly instead of reporting a failure.

Still open:
1. **The regular space is not live for online payments yet.** With live mode forced, Wallee offers no method at all, card included; without it, the methods shown can be simulated ones. TWINT isn't activated yet; the card acquirers show as active, so ask Wallee what is missing for card online.
   - The space still has the "Test" (9) and "Simulator" (8) connectors active beside the 12 of "Wallee All In One - PayFac". Only PayFac should remain; Mike has asked Wallee support.
   - Removing them may not be enough: the PayFac connectors read as active and usable, yet none is offered in forced live mode. Ask support whether PayFac is enabled for live e-commerce.
   - Building and testing don't depend on it.
   - Card can go live before TWINT. Turn RaiseNow off only when TWINT works, or nobody can pay by TWINT on their own device.
   - Once TWINT is live: does the app open on an iPhone and an Android phone, and which browser comes back?
2. Webhooks for payment page transactions.

## Steps

1. Remaining spike points, then an ADR amending 0044 and 0051.
2. Backend: `wallee_web`, attempts, settlement, reconcile, webhook. Ships switched off.
3. Checkout UI, enabled on staging, then production.
4. Store `reconciledUntil` and the "Rechnungen" page with grouped Belege (branch `feat/rechnungen-page`); then "Bezahlen" for older open bills.
5. Last RaiseNow import, migration, removal (deploy step, plus the minimum web-app version so no open tab still offers RaiseNow).

Step 4 can ship before 5, but old RaiseNow bills must stay excluded until the last RaiseNow import is booked.
