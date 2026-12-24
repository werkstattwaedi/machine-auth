// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to bills that are already out: their payment, their mail, a renewal nobody wants. */

import { Timestamp, getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { fromZonedTime } from "date-fns-tz";
import { z } from "zod";
import { ADMIN_PAID_VIA, billDocumentOf, isCollectedBeleg } from "@oww/shared";
import {
  isFreeCheckoutBeleg,
  tryGeneratePdf,
  trySendCancellationNotice,
  trySendEmail,
} from "../../invoice/bill_triggers";
import { mayJustBePaid } from "../../invoice/close_checkout_and_get_payment";
import type { BillEntity } from "../../invoice/types";
import { ONE_YEAR_MS } from "../../membership/shared";
import type { CheckoutEntity, MembershipEntity } from "../../types/firestore_entities";
import { formatWorkshopDateTime, getWorkshopTimezone } from "../../util/workshop_timezone";
import type { Data, Draft } from "./draft";
import { operation, recordInput, type Area } from "./operation";
import { refuse, say, type Phrase } from "./phrase";

const asBill = (data: Data) => data as unknown as BillEntity;
const day = (at: Date) => formatWorkshopDateTime(at, "yyyy-MM-dd");
const shownDay = (at: Timestamp) => formatWorkshopDateTime(at.toDate(), "dd.MM.yyyy");
export const chf = (amount: number) => `CHF ${amount.toFixed(2)}`;

/** Who gets the mails about a visit (`resolveBillRecipientEmail`). */
export async function recipientOf(draft: Draft, checkout: Data | null): Promise<Phrase | null> {
  const { userId, persons } = (checkout ?? {}) as Partial<CheckoutEntity>;
  if (userId) return (await draft.get(userId))?.email ? [userId] : null;
  return persons?.some(({ email }) => email?.trim()) ? ["Der Gast"] : null;
}

/** Money for it may be on its way, and nobody here knows yet. */
export function refuseWhilePaying(ref: DocumentReference, attempts: BillEntity["webAttempts"]) {
  if (Object.values(attempts ?? {}).some(mayJustBePaid)) {
    throw refuse`${ref} wird vielleicht gerade online bezahlt. Bitte in einer Stunde nochmals.`;
  }
}

/** `send_bill` of the same change: it would send nothing, and nobody would hear of the rest. */
export function refuseIfSending(
  ref: DocumentReference,
  { mailRequestedAt }: Pick<BillEntity, "mailRequestedAt">,
  now: Timestamp
) {
  if (mailRequestedAt?.isEqual(now)) {
    throw refuse`Diese Änderung schickt ${ref} schon nochmals. Beides zusammen geht nicht.`;
  }
}

const setBillPayment = operation({
  name: "set_bill_payment",
  area: "bills",
  capability: "bills.write",
  description:
    "Marks a bill as paid, or as not paid after all. Only for money somebody has seen arrive on " +
    "the account. A payment that Wallee confirmed can't be taken back.",
  label: ({ paid }) => (paid ? "Als bezahlt markieren" : "Zahlung zurücknehmen"),
  input: z.strictObject({
    bill: recordInput("the bill"),
    paid: z.boolean(),
    paidVia: z.enum(ADMIN_PAID_VIA).optional().describe("Needed with paid: true."),
    paidAt: z.iso.date().optional().describe("Booking date, YYYY-MM-DD. Today if left out."),
  }),
  async plan({ draft, load, now }, { bill, paid, paidVia, paidAt }) {
    const { ref, data } = await load(bill, "bills");
    const stored = asBill(data);
    if (stored.cancelledAt) throw refuse`${ref} ist storniert.`;
    if (isCollectedBeleg(stored)) {
      throw refuse`${ref} wird mit der Sammelrechnung bezahlt${stored.aggregatedIntoBillRef ? say`: ${stored.aggregatedIntoBillRef}` : "; die gibt es noch nicht"}.`;
    }
    const byHand =
      !stored.paidVia || (ADMIN_PAID_VIA as readonly string[]).includes(stored.paidVia);
    if (stored.paidAt && !byHand) {
      throw refuse`Die Zahlung von ${ref} hat niemand von Hand eingetragen, darum lässt sie sich nicht ändern.`;
    }
    if (paid) {
      if (!paidVia) throw refuse`Es fehlt, worüber bezahlt wurde (paidVia).`;
      refuseWhilePaying(ref, stored.webAttempts);
      if (paidAt && paidAt > day(now.toDate())) throw refuse`Das Zahlungsdatum ist in der Zukunft.`;
      if (paidAt && paidAt < day(stored.created.toDate())) {
        throw refuse`Das Zahlungsdatum ist vor der Rechnung (${shownDay(stored.created)}).`;
      }
      // Noon, so that it is that day wherever it is read.
      const at = paidAt
        ? Timestamp.fromDate(fromZonedTime(`${paidAt}T12:00:00`, getWorkshopTimezone()))
        : now;
      draft.put(ref, { ...data, paidAt: at, paidVia });
    } else {
      if (paidVia || paidAt) throw refuse`paidVia und paidAt gehören zu einer Zahlung.`;
      draft.put(ref, { ...data, paidAt: null, paidVia: null });
    }
    return async () => ({
      effects: paid
        ? []
        : [
            say`${ref} über ${chf(stored.amount)} ist danach wieder offen. Es geht keine Mail hinaus.`,
          ],
    });
  },
});

const sendBill = operation({
  name: "send_bill",
  area: "bills",
  capability: "bills.write",
  description:
    "Sends the mail with the bill or receipt (again), only to the address stored for the person. " +
    "If that is wrong, somebody has to change it in the admin app first.",
  label: () => "Mail senden",
  input: z.strictObject({ bill: recordInput("the bill") }),
  undo: false,
  recordsAreDetails: true,
  async plan({ draft, load, now, after }, { bill }) {
    const { ref, data } = await load(bill, "bills");
    const stored = asBill(data);
    if (stored.cancelledAt) throw refuse`${ref} ist storniert.`;
    refuseIfSending(ref, stored, now);
    const collected = isCollectedBeleg(stored);
    if (collected && stored.supersedesBillRef && stored.aggregatedIntoBillRef) {
      throw refuse`${ref} geht nur zusammen mit der Sammelrechnung hinaus: ${stored.aggregatedIntoBillRef}.`;
    }
    if (!collected && !stored.paymentMethodConfirmationTime) {
      throw refuse`${ref} hat noch keine Zahlungsart.`;
    }
    if (stored.paidVia === "free" && !stored.supersedesBillRef && !isFreeCheckoutBeleg(stored)) {
      throw refuse`Für ${ref} über CHF 0 gibt es keine Mail.`;
    }
    const to = await recipientOf(
      draft,
      stored.checkouts[0] && (await draft.get(stored.checkouts[0]))
    );
    if (!to) throw refuse`Zu ${ref} ist keine Adresse hinterlegt.`;
    const asksForMoney =
      !!stored.paidAt &&
      stored.paidVia !== "free" &&
      ["rechnung", "sammelrechnung"].includes(billDocumentOf(stored));
    draft.put(ref, { ...data, emailSentAt: null, emailSkippedReason: null, mailRequestedAt: now });
    after(async () => {
      if ((await tryGeneratePdf(ref.id)) && (await trySendEmail(ref.id))) return null;
      // A cancellation is only told to whoever got the bill.
      const isSent = await getFirestore().runTransaction(async (tx) => {
        const sent = (await tx.get(ref)).get("emailSentAt");
        if (!sent && stored.emailSentAt) tx.update(ref, { emailSentAt: stored.emailSentAt });
        return !!sent;
      });
      // The hourly retry was faster.
      if (isSent) return null;
      return say`Die Mail mit ${ref} ging nicht hinaus. Versuche es später nochmals.`;
    });
    return async () => ({
      effects: [
        say`${to} bekommt eine Mail mit ${ref}${stored.emailSentAt ? `, wie schon am ${shownDay(stored.emailSentAt)}` : ""}.`,
        ...(asksForMoney
          ? [say`${ref} ist schon bezahlt. Die Mail bittet trotzdem um die Zahlung.`]
          : []),
      ],
    });
  },
});

const RENEWAL_REASONS = { left: "Austritt", on_request: "Auf Wunsch" } as const;
/** The trigger adds the year within seconds; by then it has failed. */
const PROCESSING_MS = 10 * 60 * 1000;

const cancelRenewal = operation({
  name: "cancel_renewal",
  area: "bills",
  capability: "bills.write",
  description:
    "Cancels the unpaid bill for the next year of a membership, takes back the year it added, and " +
    "ends the renewal, so that no other bill follows.",
  label: () => "Verlängerung stornieren",
  input: z.strictObject({
    bill: recordInput("the bill; its source is membership-renewal"),
    reason: z.enum(["left", "on_request"]).describe("The person reads it in the mail."),
  }),
  undo: false,
  async plan({ draft, load, now, uid, after }, { bill, reason }) {
    const { ref, data } = await load(bill, "bills");
    const stored = asBill(data);
    if (stored.source !== "membership-renewal") {
      throw refuse`${ref} ist keine Rechnung für eine Verlängerung.`;
    }
    if (stored.cancelledAt) throw refuse`${ref} ist schon storniert.`;
    if (stored.paidAt) throw refuse`${ref} ist schon bezahlt.`;
    refuseWhilePaying(ref, stored.webAttempts);
    refuseIfSending(ref, stored, now);
    const cancelled = {
      cancelledAt: now,
      cancelledBy: uid,
      cancellationReason: RENEWAL_REASONS[reason],
    };
    draft.put(ref, { ...data, ...cancelled });

    const all = getFirestore().collection("memberships");
    const changed: { ref: DocumentReference; takesYear: boolean }[] = [];
    const [checkoutRef] = stored.checkouts;
    const has = (m: Data) =>
      (m as unknown as MembershipEntity).paymentCheckouts?.some((r) => r.path === checkoutRef.path);
    const pending = await draft.find(
      all,
      all.where("pendingRenewalBill", "==", ref),
      (m) => (m.pendingRenewalBill as DocumentReference | null | undefined)?.path === ref.path
    );
    if (pending.length > 0 && now.toMillis() - stored.created.toMillis() < PROCESSING_MS) {
      throw refuse`${ref} wird gerade verarbeitet. Bitte in ein paar Minuten nochmals.`;
    }
    for (const membership of pending) {
      draft.put(membership.ref, { ...membership.data, pendingRenewalBill: null, autoRenew: false });
      changed.push({ ref: membership.ref, takesYear: false });
    }
    for (const membership of await draft.find(
      all,
      all.where("paymentCheckouts", "array-contains", checkoutRef),
      (m) => !!has(m)
    )) {
      const { validUntil, paymentCheckouts } = membership.data as unknown as MembershipEntity;
      draft.put(membership.ref, {
        ...membership.data,
        validUntil: Timestamp.fromMillis(validUntil.toMillis() - ONE_YEAR_MS),
        paymentCheckouts: paymentCheckouts.filter((r) => r.path !== checkoutRef.path),
        autoRenew: false,
      });
      changed.push({ ref: membership.ref, takesYear: true });
    }
    const checkout = await draft.get(checkoutRef);
    if (checkout) {
      // Null queues it for the statistics, as at a correction.
      draft.put(checkoutRef, {
        ...checkout,
        status: "cancelled",
        ...cancelled,
        statsFlushedAt: null,
      });
    }
    after(async () =>
      (await trySendCancellationNotice(ref.id))
        ? null
        : say`Die Mail zu ${ref} ist noch nicht draussen. Sie geht in der nächsten Stunde von selbst.`
    );

    return async () => {
      const effects: Phrase[] = [say`${ref} über ${chf(stored.amount)} wird storniert.`];
      for (const { ref: membership, takesYear } of changed) {
        const final = (await draft.get(membership)) as unknown as MembershipEntity | null;
        if (!final) continue;
        const isOver = final.validUntil.toMillis() <= now.toMillis();
        effects.push(
          say`${membership} endet ${takesYear ? "wieder" : ""} am ${shownDay(final.validUntil)} und verlängert sich nicht mehr.`
        );
        if (isOver) effects.push(say`Damit ist sie abgelaufen: ab sofort normale Preise.`);
      }
      if (changed.length === 0) effects.push(say`Eine Mitgliedschaft dazu gibt es nicht mehr.`);
      effects.push(await noticeOf(draft, stored, checkout, cancelled.cancellationReason));
      return { effects };
    };
  },
});

/** Who hears of a cancellation without a replacement (`trySendCancellationNotice`). */
export async function noticeOf(
  draft: Draft,
  { emailSentAt }: Pick<BillEntity, "emailSentAt">,
  checkout: Data | null,
  reason: string
): Promise<Phrase> {
  if (!emailSentAt) return say`Es geht keine Mail hinaus, weil die Rechnung nie verschickt wurde.`;
  const to = await recipientOf(draft, checkout);
  return to
    ? say`${to} bekommt eine Mail dazu, mit dem Grund «${reason}».`
    : say`Es geht keine Mail hinaus, weil keine Adresse hinterlegt ist.`;
}

export const BILL_OPERATIONS = [setBillPayment, sendBill, cancelRenewal];

export const BILLS_AREA: Area = {
  description:
    "Bills that are out: whether they are paid, their mail, and the bill for the next year of a " +
    "membership. Read them with query_data from bills. If something on a bill is wrong, correct " +
    "the visit it is for (area visits).",
  // For undoing: the bill may have been replaced or paid since.
  async check(draft) {
    const problems: Phrase[] = [];
    for (const { ref, kind, fields } of draft.writes()) {
      if (ref.parent.id !== "bills" || kind !== "update") continue;
      const bill = asBill((await draft.get(ref))!);
      if (!bill.paidAt || !fields.some(({ path }) => path[0] === "paidAt")) continue;
      if (bill.cancelledAt) problems.push(say`${ref} ist inzwischen storniert.`);
      else if (Object.values(bill.webAttempts ?? {}).some(mayJustBePaid)) {
        problems.push(say`${ref} wird vielleicht gerade online bezahlt.`);
      }
    }
    return problems;
  },
};
