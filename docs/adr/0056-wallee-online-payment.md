# ADR-0056: Online Payment on Wallee's Payment Page

**Status:** Accepted (amended 2026-12-24 by [ADR-0058](0058-feature-flags.md): offered only where the feature flag `walleeWeb` is on)

**Date:** 2026-12-22

**Amends:** [ADR-0044](0044-payment-integrations-per-client-type.md) (a method can be limited to one client type), [ADR-0051](0051-wallee-terminal-lti-webhook.md) (the settlement also takes online payments; Wallee works without a terminal)

**Applies to:** `shared/src/payment-methods.ts` (`wallee_web`), `shared/src/web-payment.ts`, `functions/src/payments/wallee.ts`, `firestore/firestore.rules` (`webAttempts`), the checkout's step 3 and "Rechnungen" page

## Context

On their own device, people pay by TWINT through a RaiseNow PayLink. Nobody confirms that payment: the bill carries the person's promise, and missing money is found only when the RaiseNow report is imported. Wallee, which already runs the kiosk's terminal, also offers payment pages with TWINT and cards, and tells our server when money arrived.

An older open bill can only be paid by bank transfer today.

Tests in a Wallee test space (`docs/plans/wallee-online.md`) showed what the design has to live with:
- An aborted TWINT payment stays unfinished on Wallee's page until it times out after 30 minutes or more. The API can't cancel it; opening its page again continues it.
- After a card payment the person can be back before the payment is final.
- A transaction's `environment` says `LIVE` even for simulated payments. Only `authorizationEnvironment` tells them apart.

## Decision

1. **A redirect to Wallee's payment page**, where the person chooses TWINT or card. No third-party script runs in our app.
2. **New method `wallee_web`** ("Online bezahlen"): confirmed by the provider like the terminal, so the document is a Quittung. It works on a person's own device only. The shared method list refuses it for the kiosk, so a wrong config fails before the deploy. It is off until it is configured.
3. **It pays a visit or a bill.**
   - *Visit:* stays open until Wallee approves the payment (see the 2026-12-25 amendment) and closes once it confirms the money. The priced close is stored as an attempt on the checkout, as in ADR-0051, reference `{P|S}-web-{checkoutId}-{n}`.
   - *Open bill:* the attempt is stored on the bill, reference `{P|S}-bill-{billId}-{n}`. Settling marks it paid; its method and document stay what was committed (ADR-0052). No mail.
4. **Only Wallee's word, read by the server, settles.** Three things start that reading: the person's return, the webhook and the nightly reconcile. The return address is the same for success and failure and proves nothing. Unlike at the terminal we create the transaction, so its id is stored on the attempt and only that transaction counts.
5. **Paid means captured** (`COMPLETED` or `FULFILL`), not merely `AUTHORIZED`. Payments usually complete by themselves within seconds; until then Wallee may still void them. *(2026-12-25: an approval now ends the visit for the person, see the amendment below. Paid still means captured.)* At the terminal `AUTHORIZED` keeps counting, because it lasts until the daily closing.
6. **Before a new attempt, the server asks Wallee about the earlier ones.** The invoice close, the kiosk's terminal and "Besuch stornieren" ask too. A paid one is settled; an unfinished one with the same content is continued on its page; otherwise a new transaction is created. If an old page is paid after all, that is a double charge: alerted and refunded by hand, as in ADR-0051.
7. **Production takes real money only.** The reference letter `P` creates transactions with `FORCE_PRODUCTION_ENVIRONMENT`, and the settlement refuses and alerts any payment not authorized in `PRODUCTION`. Every other environment forces simulated money.
8. **An open bill is payable online only when the bank import has covered it:** it is due on its own (unpaid, not cancelled, not collected by a Sammelrechnung) and was created before `config/paymentImport.reconciledUntil`. A newer bill may already be paid by bank transfer without us knowing. A RaiseNow bill, and an old one that stores no method, is excluded altogether: a bank statement says nothing about it, and the RaiseNow report names no period it covers. It becomes payable once the last RaiseNow import is booked and the removal of RaiseNow has turned its method into the invoice. Server and page share one function for this (`billOnlinePayability`).
9. **No client writes the attempts,** admins included: an attempt says which transaction may close a visit, and at what price.
10. **The terminal becomes optional in the config.** An empty terminal id switches off the terminal only.

## Amendment (2026-12-25): an approval ends the visit for the person

A test payment on staging was approved at once but captured only 135 seconds later. The person was back after a second, watched a spinner for 20, could do nothing but ask again, and was told to finish the visit they had just paid.

- **An approved visit awaits payment.** When the server reads `AUTHORIZED` from Wallee (on the person's return or from the webhook) and the payment could be booked, the visit moves from `open` to `awaiting_payment` with a `webApproval`, the state an approval at the terminal leads to (ADR-0051, #812). The person is done and can open another visit. It rests on Wallee's word read by the server, not on a report by a client.
- **No bill before the capture.** The bill, its Quittung and the mail come only with `COMPLETED`/`FULFILL`, so no document ever calls money settled that isn't. The page says "Zahlung genehmigt" and changes to "Bezahlt" by itself.
- **It never reopens by itself,** because another visit may be open by then. If the capture fails, the hourly job that watches the terminal's approvals alerts it after 30 minutes (`web_payment_unconfirmed`), and the team resolves it by hand.
- **An open bill** stays open until the capture; only the page shows the approval. If Wallee takes the approval back, `web_approval_lost` is logged for the daily digest.
- **An approval that can't be booked** (another amount or currency, simulated money) parks nothing, but still blocks closing the visit another way, or the person would pay twice.
- **The Quittung names Wallee's transaction number** ("Zahlungsreferenz"). Wallee has no cardholder receipt for an online payment, unlike at the terminal.

## Consequences

**Pros:**
- Money paid online is confirmed, the same way for both Wallee integrations.
- Old open bills can be paid online; unpaid RaiseNow ones once RaiseNow is removed.
- Wallee learns an amount and a reference, nothing about the visit or the person.

**Cons:**
- The redirect reloads our app, so what lives only in the page (the donation) must come back from the attempt.
- Someone who pays by bank after the import and then also online pays twice, refunded by hand. If the bank payment is booked first, Wallee's raises `web_double_charge`. In the usual order (online first) nothing can alert at once: the next import lists the bank payment under "Doppelt bezahlt".
- An old payment page stays payable for hours, not seconds as at the terminal (ADR-0051). Whoever pays it closes the visit at its old price. Left at that, anyone could open the page, work on the machines or take material, and then pay the old price. So machine time and items that were added since move to the person's next open visit, in the same transaction that settles the payment (at the terminal too). If there is no such visit one is opened with the same people, dated to the day of the paid one (or the later day the machine ran), so that a payment settled in the night doesn't cost a second usage fee. Settled the next morning, it is a left-open visit like any other: the badge asks for it to be paid first. If the person deleted the machine row meanwhile, its sessions can't be priced and are reported instead (`lostUsageIds`). Any other change (a larger quantity, other persons) is set back and reported (`web_checkout_changed`). So are a guest's added items: a guest has no next visit.
- A bill whose payment page was opened within the last hour can't be corrected yet: its money would arrive on a cancelled bill.
- A paid visit can't be corrected (ADR-0042), and online payment makes more visits paid.

**Tradeoffs:**
- *Lightbox or iframe:* keeps the person on our page, but runs Wallee's script in our app, and TWINT leaves the page anyway.
- *Payment links:* need no server call, but the buyer can change the request.
- *Refusing a new attempt while one is unfinished:* rules out double charges, but locks someone who aborted a TWINT payment out for half an hour.
- *Trusting the return address:* simpler, but anyone can open it.

RaiseNow stays until online payment with TWINT is live; its removal is a separate step.
