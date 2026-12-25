// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to visits: an open one directly, a billed one by a corrected bill (ADR-0042). */

import { Timestamp, getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { z } from "zod";
import {
  USAGE_TYPE_LABELS,
  USAGE_TYPE_ORDER,
  USER_TYPE_LABELS,
  isOwnerOnlyUsage,
  type CorrectCheckoutEntry,
  type CorrectCheckoutItemInput,
  type CorrectCheckoutPersonInput,
  type PricingModel,
  type UsageType,
  type UserType,
} from "@oww/shared";
import { isBadgeItem } from "../../badge/shared";
import { hasPendingTerminalAttempt } from "../../checkout/cancel_visit";
import { sessionsOfVisit } from "../../checkout/machine_time";
import {
  isUsageType,
  isValidItem,
  mayJustBePaid,
} from "../../invoice/close_checkout_and_get_payment";
import {
  correctInStore,
  isValidAdminItem,
  priceReplacements,
  sendCorrection,
  type CorrectionStore,
} from "../../invoice/correct_checkouts";
import { RECENT_WEB_ATTEMPT_MS } from "../../invoice/web_settlement";
import type { BillEntity } from "../../invoice/types";
import {
  priceForTier,
  type CatalogEntity,
  type CheckoutEntity,
  type CheckoutItemEntity,
  type MembershipEntity,
} from "../../types/firestore_entities";
import { chf, noticeOf, recipientOf, refuseIfSending, refuseWhilePaying } from "./bills";
import { articleInput, loadArticle } from "./catalog";
import type { Data, Draft } from "./draft";
import { membershipOf } from "./memberships";
import { operation, recordInput, type Area, type PlanContext } from "./operation";
import { counted, refuse, say, type Phrase } from "./phrase";

const asCheckout = (data: Data) => data as unknown as CheckoutEntity;
const asMembership = (data: Data) => data as unknown as MembershipEntity;
const asItem = (data: Data) => data as unknown as CheckoutItemEntity;
const cents = (n: number) => Math.round(n * 100) / 100;

const UNITS: Readonly<Partial<Record<PricingModel, string>>> = {
  area: " m²",
  length: " m",
  weight: " kg",
  time: " Std.",
  count: " Stk",
};

// --- Fields ----------------------------------------------------------------

const money = z.number().min(0).max(100_000);
const amount = {
  quantity: z
    .number()
    .positive()
    .max(100_000)
    .optional()
    .describe("In the unit of the price: pieces, m, m², kg or hours."),
  sizeCm: z
    .strictObject({
      length: z.number().positive().max(10_000),
      width: z.number().positive().max(10_000),
    })
    .optional()
    .describe("Instead of quantity where the price is per m²."),
};
const total = money.describe(
  "CHF for the whole line; only where the amount was typed (pricingModel direct) or for resin (sla)."
);
type Amount = {
  quantity?: number;
  sizeCm?: { length: number; width: number };
  totalPrice?: number;
};
const line = {
  line: recordInput("the line (checkouts/items)"),
  ...amount,
  totalPrice: total.optional(),
  remove: z.literal(true).optional().describe("Nothing else with it."),
};
const newLines = z
  .array(
    z.strictObject({
      item: articleInput,
      variantId: z
        .string()
        .max(40)
        .optional()
        .describe("Id of one of its variants; the first if left out."),
      ...amount,
      totalPrice: total.optional(),
    })
  )
  .min(1)
  .max(30)
  .optional();
type NewLine = NonNullable<z.infer<typeof newLines>>[number];
const visitInput = recordInput("the visit (checkouts)");
const cancelInput = z.literal(true).optional().describe("Cancels all of it. Nothing else with it.");

// --- Lines -----------------------------------------------------------------

async function loadLine(ctx: PlanContext, visit: DocumentReference, value: unknown) {
  const { ref, data } = await ctx.load(value, "checkouts/items");
  if (ref.parent.parent?.path !== visit.path) throw refuse`${ref} gehört nicht zu ${visit}.`;
  const item = asItem(data);
  return { ref, item, model: item.pricingModel ?? (await modelOf(ctx.draft, item)) };
}

/** A corrected visit's lines don't say how they were measured, the article does. */
async function modelOf(
  draft: Draft,
  { catalogId, variantId }: CheckoutItemEntity
): Promise<PricingModel | null> {
  const article = catalogId && ((await draft.get(catalogId)) as unknown as CatalogEntity | null);
  const variant = variantId
    ? article?.variants.find(({ id }) => id === variantId)
    : article?.variants[0];
  return variant?.pricingModel ?? null;
}

/** The articles a visit gets a membership or a badge by, not only a line. */
async function isSpecial(draft: Draft, article: DocumentReference | null | undefined) {
  const references = await draft.get(getFirestore().doc("config/catalog-references"));
  return [references?.membership, references?.badge].some(
    (special) => !!article && (special as DocumentReference | undefined)?.path === article.path
  );
}

interface Measured {
  quantity: number;
  totalPrice?: number;
  /** What somebody would have typed for it (material-picker.tsx). */
  formInputs?: CheckoutItemEntity["formInputs"];
}

/** What rounds to nothing would be dropped from the bill. */
function positive(of: DocumentReference, quantity: number): number {
  if (quantity <= 0) throw refuse`${of}: Das ist zu wenig, um es zu verrechnen.`;
  return quantity;
}

/** Null: no other amount is given. */
function measured(
  of: DocumentReference,
  model: PricingModel | null,
  { quantity, sizeCm, totalPrice }: Amount
): Measured | null {
  if (quantity === undefined && !sizeCm && totalPrice === undefined) return null;
  // Without an article somebody typed it, and either will do.
  const isAmount = model === null && quantity === undefined && !sizeCm;
  if (model === "direct" || model === "sla" || isAmount) {
    if (totalPrice === undefined || quantity !== undefined || sizeCm) {
      throw refuse`${of} hat keine Menge, sondern einen Betrag (totalPrice).`;
    }
    return { quantity: 1, totalPrice: cents(totalPrice) };
  }
  if (totalPrice !== undefined) throw refuse`${of} hat einen Preis; es braucht eine Menge.`;
  if (quantity !== undefined && sizeCm) throw refuse`${of}: Menge oder Masse, nicht beides.`;
  if (sizeCm) {
    if (model !== "area") throw refuse`${of} wird nicht nach Fläche verrechnet.`;
    const { length, width } = sizeCm;
    return {
      quantity: positive(of, Math.round(length * width * 100) / 1e6),
      formInputs: [length, width].map((n) => ({ quantity: n, unit: "cm" })),
    };
  }
  const q = positive(of, Math.round(quantity! * 1e6) / 1e6);
  if (model === "count" && !Number.isInteger(q)) throw refuse`${of} gibt es nur in ganzen Stücken.`;
  const typed: Partial<Record<PricingModel, [number, string]>> = {
    length: [100, "cm"],
    weight: [1000, "g"],
    time: [60, "min"],
    count: [1, "Stk."],
  };
  const form = model && typed[model];
  return {
    quantity: q,
    ...(form ? { formInputs: [{ quantity: cents(q * form[0]), unit: form[1] }] } : {}),
  };
}

/** A line of a visit for an article of the catalog. */
async function newLine(
  ctx: PlanContext,
  checkout: CheckoutEntity,
  { item, variantId, ...given }: NewLine
): Promise<{ article: DocumentReference; line: CheckoutItemEntity }> {
  const { ref, data } = await loadArticle(ctx, item);
  if (await isSpecial(ctx.draft, ref)) throw refuse`${ref} lässt sich hier nicht verkaufen.`;
  const { name, variants, workshops, type, active } = data as unknown as CatalogEntity;
  // A bill from before may well need one that is gone by now.
  if (!active && checkout.status === "open") throw refuse`${ref} ist ausgeschaltet.`;
  const variant = variantId ? variants.find(({ id }) => id === variantId) : variants[0];
  if (!variant) {
    throw refuse`${ref} gibt es nur als ${variants.map(({ id }) => id).join(", ")} (variantId).`;
  }
  const amounts = measured(ref, variant.pricingModel, given);
  if (!amounts) throw refuse`${ref}: Es fehlt, wie viel.`;
  const typed = amounts.totalPrice;
  const price = typed ?? priceForTier(variant.unitPrice, await tierOf(ctx, checkout));
  const visited = checkout.workshopsVisited ?? [];
  return {
    article: ref,
    line: {
      workshop: workshops?.find((w) => visited.includes(w)) ?? workshops?.[0] ?? "diverses",
      description: variant.label ? `${name} · ${variant.label}` : name,
      origin: "manual",
      type: type ?? "material",
      catalogId: ref,
      variantId: variant.id,
      pricingModel: variant.pricingModel,
      created: ctx.now,
      quantity: amounts.quantity,
      unitPrice: price,
      totalPrice: typed ?? cents(amounts.quantity * price),
      ...(amounts.formInputs ? { formInputs: amounts.formInputs } : {}),
    },
  };
}

/** On an open visit today's price; on a billed one that of the day of the visit. */
async function tierOf(
  { draft, now }: PlanContext,
  { userId, created, status }: CheckoutEntity
): Promise<"member" | "none"> {
  const user = userId && (await draft.get(userId));
  if (!user) return "none";
  if (status === "open") {
    return (await membershipOf(draft, user, now.toMillis())) ? "member" : "none";
  }
  const all = getFirestore().collection("memberships");
  const theirs = await draft.find(all, all.where("members", "array-contains", userId), (data) =>
    asMembership(data).members.some(({ path }) => path === userId.path)
  );
  return theirs.some(({ data }) => {
    const { status: now, created: since, validUntil } = asMembership(data);
    // Nothing says when one was cancelled, and its end stays as it was.
    return (
      now !== "cancelled" &&
      (since?.toMillis() ?? 0) <= created.toMillis() &&
      validUntil.toMillis() > created.toMillis()
    );
  })
    ? "member"
    : "none";
}

const shownAmount = ({
  quantity,
  pricingModel,
  totalPrice,
}: Pick<CheckoutItemEntity, "quantity" | "pricingModel" | "totalPrice">) => {
  const unit = pricingModel && UNITS[pricingModel];
  return unit ? `${quantity}${unit}, ${chf(totalPrice)}` : chf(totalPrice);
};
const changedLine = (
  ref: DocumentReference,
  before: Parameters<typeof shownAmount>[0],
  after: Parameters<typeof shownAmount>[0]
) => say`${ref}: ${shownAmount(before)} → ${shownAmount(after)}.`;
const removedLine = (ref: DocumentReference, item: CheckoutItemEntity) =>
  say`${ref} kommt weg (${shownAmount(item)}).`;
const addedLine = (article: DocumentReference, item: CheckoutItemEntity) =>
  say`${article} kommt dazu (${shownAmount(item)}).`;

// --- Open visits -----------------------------------------------------------

const setVisit = operation({
  name: "set_visit",
  area: "visits",
  capability: "visits.write",
  description:
    "Changes the lines of an open visit, or cancels it. For one that has a bill use correct_visit.",
  label: ({ cancel }) => (cancel ? "Besuch stornieren" : "Besuch ändern"),
  input: z.strictObject({
    visit: visitInput,
    lines: z.array(z.strictObject(line)).min(1).max(100).optional(),
    addLines: newLines,
    cancel: cancelInput,
  }),
  async plan(ctx, { visit, lines = [], addLines = [], cancel }) {
    const { draft, now, uid } = ctx;
    const { ref, data } = await ctx.load(visit, "checkouts");
    const checkout = asCheckout(data);
    if (checkout.status !== "open") {
      throw checkout.status === "awaiting_payment"
        ? refuse`Die Zahlung für ${ref} wird gerade bestätigt.`
        : refuse`${ref} ist nicht mehr offen.`;
    }
    const nowMs = now.toMillis();
    if (hasPendingTerminalAttempt(checkout, nowMs)) {
      throw refuse`${ref} wird vielleicht gerade am Terminal bezahlt. Bitte in ein paar Minuten nochmals.`;
    }
    refuseWhilePaying(ref, checkout.webAttempts);
    const items = await draft.all(ref.collection("items"));

    if (cancel) {
      if (lines.length + addLines.length > 0) throw refuse`Stornieren geht nur allein.`;
      // Wallee can't be asked from here, and may still take the money.
      const began = Object.values(checkout.webAttempts ?? {}).some(
        ({ createdAt, transactionId }) =>
          transactionId !== null && nowMs - createdAt.toMillis() < RECENT_WEB_ATTEMPT_MS
      );
      if (began) {
        throw refuse`Für ${ref} wurde eine Online-Zahlung begonnen. Stornieren geht erst eine Woche danach.`;
      }
      const { terminalAttempts: _t, webAttempts: _w, ...rest } = data;
      // Without `statsFlushedAt`, as in cancel_visit.ts: it never had costs.
      draft.put(ref, { ...rest, status: "cancelled", cancelledAt: now, cancelledBy: uid });
      const hasSessions = await draft.finds(sessionsOfVisit(ref));
      const sum = [...items.values()].reduce((all, item) => all + asItem(item).totalPrice, 0);
      return async () => ({
        effects: [
          items.size > 0
            ? say`${counted(items.size, "Position", "Positionen")} über ${chf(cents(sum))} ${items.size === 1 ? "wird" : "werden"} nicht verrechnet.`
            : say`Es ist nichts darauf erfasst.`,
          ...(hasSessions ? [say`Auch die Maschinenzeit wird nicht verrechnet.`] : []),
        ],
      });
    }

    if (lines.length + addLines.length === 0) throw refuse`Es fehlt, was anders sein soll.`;
    const touched: DocumentReference[] = [];
    const removed: DocumentReference[] = [];
    for (const { line: value, remove, ...given } of lines) {
      const { ref: at, item, model } = await loadLine(ctx, ref, value);
      if (remove) {
        if (Object.values(given).some((v) => v !== undefined)) {
          throw refuse`${at}: Entweder weg oder anders.`;
        }
        draft.put(at, null);
        if (item.type === "machine") removed.push(at);
        touched.push(at);
        continue;
      }
      if (isBadgeItem(item) || (await isSpecial(draft, item.catalogId)))
        throw refuse`${at} lässt sich nur entfernen.`;
      if (model === "sla") {
        throw refuse`${at}: Harz und Schichten kann nur die Person selbst ändern. Entfernen geht.`;
      }
      if (model === "area" && !given.sizeCm) throw refuse`${at} braucht neue Masse (sizeCm).`;
      const amounts = measured(at, model, given);
      if (!amounts) throw refuse`${at}: Es fehlt, was anders sein soll.`;
      const unitPrice = amounts.totalPrice ?? item.unitPrice;
      draft.put(at, {
        ...item,
        quantity: amounts.quantity,
        unitPrice,
        totalPrice: amounts.totalPrice ?? cents(amounts.quantity * unitPrice),
        ...(item.formInputs && amounts.formInputs ? { formInputs: amounts.formInputs } : {}),
      } as unknown as Data);
      touched.push(at);
    }
    const added: { ref: DocumentReference; article: DocumentReference }[] = [];
    const workshops = new Set(checkout.workshopsVisited ?? []);
    for (const [i, given] of addLines.entries()) {
      const { article, line: item } = await newLine(ctx, checkout, given);
      if (item.pricingModel === "sla") {
        throw refuse`${article}: Harz und Schichten kann nur die Person selbst erfassen.`;
      }
      if (item.pricingModel === "area" && !item.formInputs) {
        throw refuse`${article} braucht Masse (sizeCm).`;
      }
      const at = await ctx.create(ref.collection("items"), String(i));
      draft.put(at, item as unknown as Data);
      workshops.add(item.workshop);
      added.push({ ref: at, article });
    }
    if (workshops.size > (checkout.workshopsVisited ?? []).length) {
      draft.put(ref, { ...data, workshopsVisited: [...workshops] });
    }

    return async () => {
      const effects: Phrase[] = [];
      for (const at of touched) {
        const [before, after] = [await draft.before(at), await draft.get(at)];
        if (before && !after) effects.push(removedLine(at, asItem(before)));
        else if (before && after) effects.push(changedLine(at, asItem(before), asItem(after)));
      }
      for (const { ref: at, article } of added) {
        const item = await draft.get(at);
        if (item) effects.push(addedLine(article, asItem(item)));
      }
      if (removed.length > 0) {
        effects.push(say`Die Maschinenzeit bleibt im Protokoll, wird aber nicht verrechnet.`);
      }
      return { effects };
    };
  },
  recordsAreDetails: true,
});

// --- Visits with a bill ----------------------------------------------------

const REASONS = {
  wrong_quantity: "Falsche Menge",
  wrong_item: "Falscher Artikel",
  not_taken: "Nicht bezogen",
  recorded_twice: "Doppelt erfasst",
  wrong_usage_type: "Falsche Nutzungsart",
  wrong_persons: "Falsche Personen",
  on_request: "Auf Wunsch",
} as const;
const MAX_VISITS = 10;
/** The stored sums are before the discount of a usage type; lines speak for themselves. */
const SUMS = [
  ["entryFees", "Nutzungsgebühren"],
  ["discountAmount", "Rabatt"],
  ["tip", "Trinkgeld"],
] as const;

const personChange = z.strictObject({
  person: z.int().min(0).max(99).describe("Place in `persons` of the visit, from 0."),
  usageType: z.enum(USAGE_TYPE_ORDER as [UsageType, ...UsageType[]]).optional(),
  userType: z.enum(["erwachsen", "kind", "firma"]).optional(),
  feeWaived: z
    .boolean()
    .optional()
    .describe("true: pays no entry fee, as if already paid that day."),
  remove: z.literal(true).optional().describe("Nothing else with it."),
});

const correctVisit = operation({
  name: "correct_visit",
  area: "visits",
  capability: "visits.write",
  description:
    "Corrects or cancels visits that have an unpaid bill: the bill is cancelled " +
    "and, unless `cancel`, replaced by a corrected one, which goes out by mail. Leave out what " +
    "should stay. Visits on the same Sammelrechnung belong into one operation. A line with another price than in the catalog, and a new person, are only " +
    "possible in the admin app.",
  label: ({ visits }) =>
    visits.every(({ cancel }) => cancel) ? "Rechnung stornieren" : "Rechnung korrigieren",
  input: z.strictObject({
    reason: z
      .enum(Object.keys(REASONS) as [keyof typeof REASONS, ...(keyof typeof REASONS)[]])
      .describe("The person reads it in the mail."),
    visits: z
      .array(
        z.strictObject({
          visit: visitInput,
          lines: z.array(z.strictObject(line)).min(1).max(100).optional(),
          addLines: newLines,
          persons: z.array(personChange).min(1).max(30).optional(),
          tip: money.optional().describe("CHF"),
          cancel: cancelInput,
        })
      )
      .min(1)
      .max(MAX_VISITS),
  }),
  undo: false,
  recordsAreDetails: true,
  async plan(ctx, { reason, visits }) {
    const { draft, now, uid } = ctx;
    const db = getFirestore();
    const says = new Map<string, Phrase[]>();
    const charged: { visit: DocumentReference; at: number }[] = [];
    const corrections: CorrectCheckoutEntry[] = [];
    for (const { visit, cancel, ...changes } of visits) {
      const { ref, data } = await ctx.load(visit, "checkouts");
      if (says.has(ref.id)) throw refuse`${ref} kommt mehrmals vor.`;
      const checkout = asCheckout(data);
      if (checkout.status === "open") {
        throw refuse`${ref} ist noch offen und hat keine Rechnung (set_visit).`;
      }
      const bill = checkout.billRef && (await draft.get(checkout.billRef));
      if (bill) {
        refuseIfSending(checkout.billRef!, asBill(bill), now);
        const into = asBill(bill).aggregatedIntoBillRef;
        const collected = into && (await draft.get(into));
        if (collected) {
          refuseIfSending(into, asBill(collected), now);
          if (!(await draft.before(into))) {
            throw refuse`${ref} ist auf derselben Sammelrechnung wie ein anderer Besuch dieser Änderung. Beide gehören in dieselbe Operation.`;
          }
        }
      }
      if (cancel) {
        if (Object.values(changes).some((v) => v !== undefined)) {
          throw refuse`${ref}: Stornieren geht nur allein.`;
        }
        says.set(ref.id, []);
        corrections.push({ checkoutId: ref.id, replacement: null });
        continue;
      }
      if (Object.values(changes).every((v) => v === undefined)) {
        throw refuse`${ref}: Es fehlt, was anders sein soll.`;
      }
      const { items, effects } = await correctedLines(ctx, ref, checkout, changes);
      const persons = correctedPersons(ref, checkout, changes.persons ?? [], effects);
      const tip = changes.tip ?? checkout.summary?.tip ?? 0;
      if (effects.length === 0 && tip === (checkout.summary?.tip ?? 0)) {
        throw refuse`${ref} ist schon so.`;
      }
      for (const { person, feeWaived } of changes.persons ?? []) {
        if (feeWaived !== false) continue;
        const gone = changes.persons!.filter((p) => p.remove && p.person < person).length;
        charged.push({ visit: ref, at: person - gone });
      }
      corrections.push({ checkoutId: ref.id, replacement: { persons, items, tip } });
      says.set(ref.id, effects);
    }

    const outcome = await refusing(async () => {
      const prepared = await priceReplacements(db, corrections, now);
      for (const { visit, at } of charged) {
        if (prepared.get(visit.id)?.persons[at]?.entryFeeWaivedToday) {
          throw refuse`${visit}: Die Nutzungsgebühr wurde an diesem Tag schon bei einem anderen Besuch bezahlt. Soll auch jener storniert werden, dann zuerst in einer eigenen Änderung.`;
        }
      }
      return correctInStore(draftStore(ctx), db, {
        reason: REASONS[reason],
        corrections,
        prepared,
        adminUid: uid,
        now,
      });
    });
    ctx.after(
      async () =>
        (await sendCorrection(outcome))
          ? null
          : say`Noch nicht alle Mails sind draussen. Sie gehen in der nächsten Stunde von selbst.`,
      outcome.topLevelBillIds.length +
        outcome.noticeBillIds.length +
        (outcome.revisionBillId ? 1 : 0)
    );

    return async () => {
      const effects: Phrase[] = [];
      const bills = db.collection("bills");
      const replaced = async (ref: DocumentReference) => {
        const bill = (await draft.get(ref)) as unknown as BillEntity;
        const by = bill.supersededByBillRef;
        const after = by && ((await draft.get(by)) as unknown as BillEntity);
        effects.push(
          by && after
            ? say`${ref} über ${chf(bill.amount)} wird ersetzt durch ${by} über ${chf(after.amount)}.`
            : say`${ref} über ${chf(bill.amount)} wird storniert.`
        );
        return { bill, after };
      };
      for (const { checkoutId } of corrections) {
        const checkoutRef = db.collection("checkouts").doc(checkoutId);
        const checkout = asCheckout((await draft.get(checkoutRef))!);
        effects.push(...says.get(checkoutId)!);
        const next = checkout.supersededByCheckoutRef;
        if (next) {
          const [was, is] = [checkout, asCheckout((await draft.get(next))!)].map((c) => c.summary);
          for (const [key, label] of SUMS) {
            const [from, to] = [was?.[key] ?? 0, is?.[key] ?? 0];
            if (from !== to) effects.push(say`${label}: ${chf(from)} → ${chf(to)}.`);
          }
        }
        const { bill, after } = await replaced(checkout.billRef!);
        // Of the Sammelrechnung there is only one mail, below.
        if (bill.aggregatedIntoBillRef) continue;
        effects.push(
          after
            ? await mailOf(draft, after, REASONS[reason])
            : await noticeOf(draft, bill, checkout as unknown as Data, REASONS[reason])
        );
      }
      const old = new Set<string>();
      for (const id of outcome.cancelledBillIds) {
        const { aggregatedIntoBillRef: into } = asBill((await draft.before(bills.doc(id))) ?? {});
        if (into) old.add(into.path);
      }
      for (const path of old) {
        const { bill, after } = await replaced(db.doc(path));
        effects.push(
          after
            ? await mailOf(draft, after, REASONS[reason])
            : await noticeOf(draft, bill, await draft.get(bill.checkouts[0]), REASONS[reason])
        );
      }
      return { effects };
    };
  },
});

const asBill = (data: Data) => data as unknown as BillEntity;

async function mailOf(draft: Draft, bill: BillEntity, reason: string): Promise<Phrase> {
  const to = await recipientOf(draft, await draft.get(bill.checkouts[0]));
  return to
    ? say`${to} bekommt die neue Rechnung per Mail, mit dem Grund «${reason}».`
    : say`Es geht keine Mail hinaus, weil keine Adresse hinterlegt ist.`;
}

type VisitChanges = {
  lines?: ({ line: unknown; remove?: true } & Amount)[];
  addLines?: NewLine[];
};

/** All lines of the replacement, and what is different about them. */
async function correctedLines(
  ctx: PlanContext,
  visit: DocumentReference,
  checkout: CheckoutEntity,
  { lines = [], addLines = [] }: VisitChanges
): Promise<{ items: CorrectCheckoutItemInput[]; effects: Phrase[] }> {
  const effects: Phrase[] = [];
  const kept = new Map(
    [...(await ctx.draft.all(visit.collection("items")))].map(([id, data]) => [id, asItem(data)])
  );
  const seen = new Set<string>();
  for (const { line: value, remove, ...given } of lines) {
    const { ref, item, model } = await loadLine(ctx, visit, value);
    if (seen.has(ref.id)) throw refuse`${ref} kommt mehrmals vor.`;
    seen.add(ref.id);
    const amounts = measured(ref, model, given);
    if (remove) {
      if (amounts) throw refuse`${ref}: Entweder weg oder anders.`;
      kept.delete(ref.id);
      effects.push(removedLine(ref, item));
      continue;
    }
    if (!amounts) throw refuse`${ref}: Es fehlt, was anders sein soll.`;
    const unitPrice = amounts.totalPrice ?? item.unitPrice;
    const after = {
      ...item,
      quantity: amounts.quantity,
      unitPrice,
      totalPrice: cents(amounts.quantity * unitPrice),
    };
    if (after.quantity === item.quantity && after.totalPrice === item.totalPrice) continue;
    kept.set(ref.id, after);
    effects.push(
      changedLine(ref, { ...item, pricingModel: model }, { ...after, pricingModel: model })
    );
  }
  const all = [...kept.values()];
  for (const given of addLines) {
    const { article, line: item } = await newLine(ctx, checkout, given);
    all.push(item);
    effects.push(addedLine(article, item));
  }
  // One without an amount was never billed (`priceCheckoutItems`).
  const items = all.filter(isValidItem).map(correctionInput);
  if (!items.every(isValidAdminItem)) {
    throw refuse`${visit} hat eine Position, die sich nur im Admin korrigieren lässt.`;
  }
  return { items, effects };
}

/**
 * As the admin app's editor does it (visit-correction.ts): a correction bills
 * quantity × price, so a resin print gets the price that gives its total. One
 * cent is only the rounded quantity of a time or an area.
 */
function correctionInput(item: CheckoutItemEntity): CorrectCheckoutItemInput {
  const { quantity, unitPrice, totalPrice, type } = item;
  const isOther = Math.abs(cents(quantity * unitPrice) - totalPrice) > 0.011;
  return {
    workshop: item.workshop,
    description: item.description,
    type: type === "machine" || type === "service" ? type : "material",
    catalogId: item.catalogId?.id ?? null,
    variantId: item.variantId ?? null,
    origin: item.origin,
    quantity,
    unitPrice: isOther ? totalPrice / quantity : unitPrice,
    totalPrice,
  };
}

/** All persons of the replacement; adds to `effects`. */
function correctedPersons(
  visit: DocumentReference,
  checkout: CheckoutEntity,
  changes: readonly z.infer<typeof personChange>[],
  effects: Phrase[]
): CorrectCheckoutPersonInput[] {
  const stored = checkout.persons ?? [];
  const ownerId = checkout.userId?.id ?? null;
  // Before each person had a type of their own, the visit had one for all.
  const legacy = isUsageType(checkout.usageType) ? checkout.usageType : "regular";
  const persons = stored.map((p): CorrectCheckoutPersonInput | null => {
    const isOwner = !!ownerId && p.userRef?.id === ownerId;
    const fallback =
      isOwnerOnlyUsage(legacy) && !(isOwner && stored.length === 1) ? "regular" : legacy;
    const { company = "", street = "", zip = "", city = "" } = p.billingAddress ?? {};
    return {
      name: p.name,
      email: p.email ?? "",
      userType: p.userType,
      userId: p.userRef?.id ?? null,
      entryFeeWaivedToday: p.entryFeeWaivedToday === true,
      usageType: isUsageType(p.usageType) ? p.usageType : fallback,
      ...(p.savedPersonId && !p.userRef ? { savedPersonId: p.savedPersonId } : {}),
      billingAddress: p.billingAddress ? { company: company ?? "", street, zip, city } : null,
    };
  });
  const seen = new Set<number>();
  for (const { person: at, remove, usageType, userType, feeWaived } of changes) {
    const person = persons[at];
    if (!person || seen.has(at)) throw refuse`${visit}: Die ${at + 1}. Person gibt es nicht.`;
    seen.add(at);
    const isChanged = [usageType, userType, feeWaived].some((v) => v !== undefined);
    if (remove ? isChanged : !isChanged) throw refuse`${visit}: Entweder weg oder anders.`;
    const ref = stored[at].userRef;
    // Claude reads this, too, so a guest has no name here.
    const who: Phrase = ref ? [ref] : [`Die ${at + 1}. Person`];
    if (remove) {
      persons[at] = null;
      effects.push(say`${who} kommt weg.`);
      continue;
    }
    if (usageType && usageType !== person.usageType) {
      const [from, to] = [person.usageType!, usageType].map((t) => USAGE_TYPE_LABELS[t]);
      effects.push(say`${who}: ${from} → ${to}.`);
    }
    if (userType && userType !== person.userType) {
      const [from, to] = [person.userType, userType].map((t) => USER_TYPE_LABELS[t as UserType]);
      effects.push(say`${who}: ${from ?? "–"} → ${to}.`);
    }
    if (feeWaived !== undefined && feeWaived !== (person.entryFeeWaivedToday ?? false)) {
      effects.push(say`${who}: ${feeWaived ? "ohne" : "mit"} Nutzungsgebühr.`);
    }
    persons[at] = {
      ...person,
      ...(usageType ? { usageType } : {}),
      ...(userType ? { userType } : {}),
      ...(feeWaived === undefined ? {} : { entryFeeWaivedToday: feeWaived }),
    };
  }
  const left = persons.filter((p) => p !== null);
  if (left.length === 0) throw refuse`${visit}: Mindestens eine Person muss bleiben.`;
  return left;
}

/** Runs the correction over the draft, exactly as the admin app's callable does. */
function draftStore({ draft, create }: PlanContext): CorrectionStore {
  const bills = getFirestore().collection("bills");
  return {
    get: async (ref) => (await draft.get(ref)) ?? undefined,
    itemsOf: async (ref) => [...(await draft.all(ref.collection("items"))).values()].map(asItem),
    collectedIn: async (into) =>
      (
        await draft.find(
          bills,
          bills.where("aggregatedIntoBillRef", "==", into),
          (data) => asBill(data).aggregatedIntoBillRef?.path === into.path
        )
      ).map(({ ref, data }) => ({ ref, bill: asBill(data) })),
    newRef: create,
    async set(ref, data) {
      await draft.get(ref);
      draft.put(ref, data as Data);
    },
    async update(ref, data) {
      draft.put(ref, { ...(await draft.get(ref)), ...data });
    },
  };
}

/** Its refusals are German and name bills by their number, and nobody else. */
async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof HttpsError)) throw err;
    throw refuse`${err.message}`;
  }
}

export const VISIT_OPERATIONS = [setVisit, correctVisit];

export const VISITS_AREA: Area = {
  description:
    "What is on a visit: an open one is changed directly, one with a bill gets a corrected bill. " +
    "Read checkouts, checkouts/items and bills with query_data first; usage_machine has the " +
    "machine time. Visits with a membership or a badge on the bill, and paid ones, can't be " +
    "corrected.",
  // Above all when undoing: the visit may have gone on since.
  async check(draft) {
    const problems: Phrase[] = [];
    const checkouts = getFirestore().collection("checkouts");
    const closed = new Map<string, DocumentReference>();
    const open = new Map<string, DocumentReference>();
    for (const { ref } of draft.writes()) {
      if (ref.parent.id === "items" && ref.parent.parent) {
        const visit = ref.parent.parent;
        const stored = await draft.before(visit);
        // Null: a correction creates it together with its lines.
        if (stored) (stored.status === "open" ? open : closed).set(visit.path, visit);
        // Deleted since, such as one a guest left behind.
        else if (!(await draft.get(visit))) closed.set(visit.path, visit);
      }
      if (ref.parent.path !== checkouts.path) continue;
      const data = await draft.get(ref);
      const owner = data?.status === "open" && asCheckout(data).userId;
      if (!owner || (await draft.before(ref))?.status === "open") continue;
      const others = await draft.find(
        checkouts,
        checkouts.where("userId", "==", owner).where("status", "==", "open"),
        (c) => c.status === "open" && asCheckout(c).userId?.path === owner.path
      );
      if (others.length > 1)
        problems.push(say`${owner} hat inzwischen einen anderen offenen Besuch.`);
    }
    for (const visit of open.values()) {
      const stored = asCheckout((await draft.before(visit))!);
      if (
        hasPendingTerminalAttempt(stored, Date.now()) ||
        Object.values(stored.webAttempts ?? {}).some(mayJustBePaid)
      ) {
        problems.push(say`${visit} wird vielleicht gerade bezahlt.`);
      }
    }
    for (const visit of closed.values()) problems.push(say`${visit} ist nicht mehr offen.`);
    return problems;
  },
};
