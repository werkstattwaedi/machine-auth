# Online payment with Wallee: test results and what is left

The design is [ADR-0056](../adr/0056-wallee-online-payment.md). This keeps what it doesn't hold: how Wallee's page behaves, what is still open, and how RaiseNow gets removed. The UI mockup of the first plan is `wallee-online/prototype.src.html`.

## Removing RaiseNow

Stored data still says `raisenow`, and bill code looks the method up in the method table, so removing the entry without migrating would break those bills. Order:

1. RaiseNow is no longer offered (`web.paymentMethods*` in the operations config), so nobody can start a payment with it any more.
2. **Last RaiseNow import**, after the last payments have arrived. Without it, bills already paid by TWINT look open and would be offered for payment again.
3. Run `scripts/backfill-bill-document.ts` where it hasn't been: bills that store no method stay unpayable online until then.
4. Migrate stored values (dry run first, then a check that none are left):
   - `paymentMethod: raisenow` → `rechnung` on bills and checkouts. The document and number stay as printed.
   - `paidVia: raisenow` → `twint`, a neutral label for how the money came. BigQuery already uses this word for older rows; its history isn't rewritten.
5. Remove the code: paylink builder and config, kiosk overlay handling for `raisenow.io`, TWINT button, method and default lists, admin import and booking option.

The privacy and stats tests carry `raisenow` fixtures and change with step 5. A kiosk without a working terminal then offers only the invoice.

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
1. Going live, method by method. The state of the space and the contract belongs in the private operations repo, not here.
   - Card can go live before TWINT.
   - Once TWINT is live: does the app open on an iPhone and an Android phone, and which browser comes back?
2. Webhooks for payment page transactions.
3. Paid visits can't be corrected (ADR-0042). With online payment that affects many more visits, so #803 (refund through the API) gets more urgent.

The removal is a deploy step. It also sets the minimum web-app version, so that no open tab still offers RaiseNow.
