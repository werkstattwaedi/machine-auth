// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `correctCheckouts` — admin cancellation / corrected re-issue of closed
 * visits (ADR-0042). One reason, a list of visits; each entry is a pure
 * cancellation or a cancellation plus an edited replacement.
 *
 * Everything happens in ONE transaction — including, when a Beleg inside a
 * sent Sammelrechnung is touched, cancelling that Sammelrechnung and
 * minting its revision from the surviving Belege plus the replacements
 * (`reviseSammelrechnung`). Batching
 * several Beleg fixes into one revision is the admin's choice in the UI:
 * the Sammelrechnung page commits N entries at once.
 *
 * Cancelled docs stay in place as the as-sent record; replacements are new
 * docs linked both ways (`supersedes…` / `supersededBy…`). Mail goes out
 * inline afterwards like monthlyBillRun does — one mail per top-level bill
 * (see `bill_triggers.ts`): the corrected Rechnung / Quittung /
 * un-aggregated Beleg mails itself, a Sammelrechnung revision mails once
 * with its replacement Belege attached, a pure cancellation sends a notice.
 */

import * as logger from "firebase-functions/logger";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import {
  getFirestore,
  Timestamp,
  type CollectionReference,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import {
  CANCEL_REASON_MIN_LENGTH,
  MAX_CANCELLATION_REASON_LENGTH,
  MAX_CORRECTIONS_PER_CALL,
  type CorrectCheckoutEntry,
  type CorrectCheckoutItemInput,
  type CorrectCheckoutPersonInput,
  type CorrectCheckoutReplacement,
  type CorrectCheckoutsRequest,
  type CorrectCheckoutsResult,
  INVOICE_PAYMENT_METHOD,
  PAYMENT_METHOD_INFO,
  billDocumentOf,
  billPaymentMethodOf,
  documentFor,
  isCollectedBeleg,
  type BillDocumentType,
} from "@oww/shared";
import type {
  PaymentMethod,
  CheckoutEntity,
  CheckoutItemEntity,
  CheckoutPersonEntity,
  CheckoutSummaryEntity,
  UsageType,
} from "../types/firestore_entities";
import { formatBillReference, type BillEntity } from "./types";
import { allocateBillRevision, type BillAck, type BillWriter } from "./create_bill";
import { isBillCommitted } from "./commit_payment_method";
import { reviseSammelrechnung } from "./monthly_bill_run";
import {
  isUsageType,
  isValidItem,
  loadOwnerUsageGroups,
  markEntryFeeWaivedToday,
  priceCheckoutItems,
  resolvePersonUsageTypes,
  mayJustBePaid,
} from "./close_checkout_and_get_payment";
import {
  tryGeneratePdf,
  trySendCancellationNotice,
  trySendEmail,
} from "./bill_triggers";
import {
  detectMembershipKindForItems,
  loadMembershipCatalogId,
} from "../membership/shared";
import { isBadgeItem } from "../badge/shared";

export type {
  CorrectCheckoutEntry,
  CorrectCheckoutsRequest,
  CorrectCheckoutsResult,
};

const USER_TYPES = new Set(["erwachsen", "kind", "firma"]);
const ITEM_TYPES = new Set(["machine", "material", "service"]);
const ITEM_ORIGINS = new Set(["nfc", "manual", "qr"]);
const MAX_MONEY = 1_000_000;
const MAX_TEXT = 200;
/** Firestore auto-ids are 20 chars; leave headroom without accepting junk. */
const MAX_SAVED_PERSON_ID = 128;

// --- Payload validation ---------------------------------------------------

/**
 * Admin-supplied line item. The Admin SDK bypasses the rules' item checks
 * (`hasValidItemPricing`), so the same bounds are enforced here, plus the
 * shape the correction editor is allowed to produce. Exported for tests.
 */
export function isValidAdminItem(item: unknown): item is CorrectCheckoutItemInput {
  if (!item || typeof item !== "object") return false;
  const i = item as Record<string, unknown>;
  const money = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v < MAX_MONEY;
  return (
    typeof i.workshop === "string" && i.workshop.length > 0 && i.workshop.length <= 40 &&
    typeof i.description === "string" && i.description.trim().length > 0 &&
    i.description.length <= MAX_TEXT &&
    typeof i.type === "string" && ITEM_TYPES.has(i.type) &&
    (i.catalogId === null || (typeof i.catalogId === "string" && i.catalogId.length > 0)) &&
    (i.variantId == null || typeof i.variantId === "string") &&
    (i.origin === undefined || (typeof i.origin === "string" && ITEM_ORIGINS.has(i.origin))) &&
    money(i.quantity) && money(i.unitPrice) && money(i.totalPrice) &&
    isValidItem({ quantity: i.quantity as number, unitPrice: i.unitPrice as number, totalPrice: i.totalPrice as number })
  );
}

function isValidPerson(p: unknown): p is CorrectCheckoutPersonInput {
  if (!p || typeof p !== "object") return false;
  const x = p as Record<string, unknown>;
  const addr = x.billingAddress as Record<string, unknown> | null | undefined;
  return (
    typeof x.name === "string" && x.name.trim().length > 0 && x.name.length <= MAX_TEXT &&
    typeof x.email === "string" && x.email.length <= MAX_TEXT &&
    typeof x.userType === "string" && USER_TYPES.has(x.userType) &&
    (x.userId === null || (typeof x.userId === "string" && x.userId.length > 0)) &&
    typeof x.entryFeeWaivedToday === "boolean" &&
    isUsageType(x.usageType) &&
    (x.savedPersonId === undefined ||
      (typeof x.savedPersonId === "string" && x.savedPersonId.length > 0 &&
        x.savedPersonId.length <= MAX_SAVED_PERSON_ID)) &&
    (addr == null ||
      (typeof addr === "object" &&
        ["company", "street", "zip", "city"].every((k) => typeof addr[k] === "string")))
  );
}

function parseReplacement(r: unknown, checkoutId: string): CorrectCheckoutReplacement {
  if (!r || typeof r !== "object") {
    throw new HttpsError("invalid-argument", `${checkoutId}: replacement must be an object`);
  }
  const x = r as Record<string, unknown>;
  if (!Array.isArray(x.persons) || x.persons.length === 0 || !x.persons.every(isValidPerson)) {
    throw new HttpsError("invalid-argument", `${checkoutId}: persons[] is required and must be valid`);
  }
  if (!Array.isArray(x.items) || !x.items.every(isValidAdminItem)) {
    throw new HttpsError("invalid-argument", `${checkoutId}: items[] must be valid`);
  }
  const tip = x.tip ?? 0;
  if (typeof tip !== "number" || !Number.isFinite(tip) || tip < 0 || tip >= MAX_MONEY) {
    throw new HttpsError("invalid-argument", `${checkoutId}: invalid tip`);
  }
  return {
    persons: x.persons as CorrectCheckoutPersonInput[],
    items: x.items as CorrectCheckoutItemInput[],
    tip,
  };
}

/** Validate the wire payload; throws HttpsError on malformed input. Exported for tests. */
export function parseCorrectCheckoutsRequest(
  data: unknown,
): { reason: string; corrections: CorrectCheckoutEntry[] } {
  const req = (data ?? {}) as Partial<CorrectCheckoutsRequest>;
  const reason = typeof req.reason === "string" ? req.reason.trim() : "";
  if (reason.length < CANCEL_REASON_MIN_LENGTH || reason.length > MAX_CANCELLATION_REASON_LENGTH) {
    throw new HttpsError(
      "invalid-argument",
      `reason must be ${CANCEL_REASON_MIN_LENGTH}–${MAX_CANCELLATION_REASON_LENGTH} characters`,
    );
  }
  if (!Array.isArray(req.corrections) || req.corrections.length === 0) {
    throw new HttpsError("invalid-argument", "corrections[] is required");
  }
  if (req.corrections.length > MAX_CORRECTIONS_PER_CALL) {
    throw new HttpsError(
      "invalid-argument",
      `Too many corrections (max ${MAX_CORRECTIONS_PER_CALL} per call)`,
    );
  }
  const seen = new Set<string>();
  const corrections = req.corrections.map((c) => {
    const checkoutId = (c as CorrectCheckoutEntry | undefined)?.checkoutId;
    if (typeof checkoutId !== "string" || !checkoutId) {
      throw new HttpsError("invalid-argument", "checkoutId is required");
    }
    if (seen.has(checkoutId)) {
      throw new HttpsError("invalid-argument", `checkoutId ${checkoutId} listed twice`);
    }
    seen.add(checkoutId);
    const raw = (c as CorrectCheckoutEntry).replacement;
    return {
      checkoutId,
      replacement: raw == null ? null : parseReplacement(raw, checkoutId),
    };
  });
  return { reason, corrections };
}

// --- Entity assembly ------------------------------------------------------

function toPersonEntity(db: Firestore, p: CorrectCheckoutPersonInput): CheckoutPersonEntity {
  const person: CheckoutPersonEntity = {
    name: p.name.trim(),
    email: p.email.trim(),
    userType: p.userType,
  };
  if (p.userId) person.userRef = db.collection("users").doc(p.userId);
  if (p.billingAddress) person.billingAddress = { ...p.billingAddress };
  if (p.entryFeeWaivedToday) person.entryFeeWaivedToday = true;
  if (p.usageType) person.usageType = p.usageType;
  if (p.savedPersonId) person.savedPersonId = p.savedPersonId;
  return person;
}

/**
 * Keep a replacement line's `savedPersonId` only when the original checkout
 * carried that same id on one of its persons (issue #605): it links the
 * line to the owner's saved person, so an admin can carry an existing link
 * through a correction but not invent one. A line with a `userRef` never
 * carries one, and an id is kept on its first line only. Pure; exported for
 * tests.
 */
export function keepOriginalSavedPersonIds(
  persons: CheckoutPersonEntity[],
  original: Pick<CheckoutEntity, "persons">,
): CheckoutPersonEntity[] {
  const allowed = new Set(
    (original.persons ?? [])
      .map((p) => p.savedPersonId)
      .filter((id): id is string => !!id),
  );
  const seen = new Set<string>();
  return persons.map((p) => {
    const id = p.savedPersonId;
    if (!id) return p;
    if (!p.userRef && allowed.has(id) && !seen.has(id)) {
      seen.add(id);
      return p;
    }
    const { savedPersonId: _dropped, ...rest } = p;
    return rest;
  });
}

function toItemEntity(
  db: Firestore,
  item: CorrectCheckoutItemInput,
  now: Timestamp,
): CheckoutItemEntity {
  return {
    workshop: item.workshop,
    description: item.description.trim(),
    origin: item.origin ?? "manual",
    type: item.type,
    catalogId: item.catalogId ? db.collection("catalog").doc(item.catalogId) : null,
    variantId: item.variantId ?? null,
    created: now,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    // Never trust a client-side product. Cents, exactly like the checkout
    // wizard's line totals (Math.round(x * 100) / 100) — so an untouched
    // line reproduces its stored total instead of drifting by rounding.
    totalPrice: Math.round(item.quantity * item.unitPrice * 100) / 100,
  };
}

function hasMembershipOrBadge(
  items: CheckoutItemEntity[],
  membershipCatalogId: string | null,
): boolean {
  if (items.some(isBadgeItem)) return true;
  return membershipCatalogId !== null &&
    detectMembershipKindForItems(items, membershipCatalogId) !== null;
}

export interface PreparedReplacement {
  persons: CheckoutPersonEntity[];
  items: CheckoutItemEntity[];
  summary: CheckoutSummaryEntity;
  workshopsVisited: string[];
  usageType: UsageType;
}

interface LoadedEntry {
  checkoutId: string;
  checkoutRef: DocumentReference;
  checkout: CheckoutEntity;
  items: CheckoutItemEntity[];
  billRef: DocumentReference;
  bill: BillEntity;
  replacement: PreparedReplacement | null;
}

/** Money for a bill cancelled meanwhile would have to be sorted out by hand. */
function assertNotBeingPaidOnline(bill: BillEntity, label: string): void {
  if (!Object.values(bill.webAttempts ?? {}).some(mayJustBePaid)) return;
  throw new HttpsError(
    "failed-precondition",
    `${label} wird vielleicht gerade online bezahlt. Bitte versuche es in einer Stunde nochmals.`,
  );
}

function refLabel(bill: BillEntity): string {
  return formatBillReference(bill);
}

/**
 * The replacement's method and document (BIL-17): the original's, so a
 * TWINT Beleg stays a Beleg and an earlier Quittung a Quittung. The
 * replacement is committed at once, so an original without a method needs
 * one: CHF 0 stays without, otherwise the tab last tapped on the checkout,
 * or the QR-Rechnung — a Sammelrechnung tab nobody committed is not a
 * Beleg the monthly run would collect.
 */
export function replacementBilling(
  bill: BillEntity,
  checkout: CheckoutEntity,
  amount: number,
): { paymentMethod: PaymentMethod | null; document: BillDocumentType } {
  // An unconfirmed checkout's method is only the tab last tapped.
  const legacyMethod = isBillCommitted(bill) ? checkout.paymentMethod : null;
  const kept = billPaymentMethodOf(bill, legacyMethod);
  if (kept || amount === 0) {
    return { paymentMethod: kept, document: billDocumentOf(bill, legacyMethod) };
  }
  const tapped = checkout.paymentMethod ?? null;
  const paymentMethod =
    tapped && !PAYMENT_METHOD_INFO[tapped].isAggregated ? tapped : INVOICE_PAYMENT_METHOD;
  return { paymentMethod, document: documentFor(paymentMethod) };
}

// --- Correcting -----------------------------------------------------------

/**
 * Where a correction reads and writes: the callable's transaction, or a change
 * that is only prepared so far (ADR-0057).
 */
export interface CorrectionStore extends BillWriter {
  get(ref: DocumentReference): Promise<DocumentData | undefined>;
  itemsOf(checkoutRef: DocumentReference): Promise<CheckoutItemEntity[]>;
  /** The Belege collected in a Sammelrechnung. */
  collectedIn(billRef: DocumentReference): Promise<{ ref: DocumentReference; bill: BillEntity }[]>;
  /** `key`: unique within this correction. */
  newRef(collection: CollectionReference, key: string): Promise<DocumentReference>;
}

function transactionStore(tx: Transaction, db: Firestore): CorrectionStore {
  return {
    get: async (ref) => (await tx.get(ref)).data(),
    itemsOf: async (ref) =>
      (await tx.get(ref.collection("items"))).docs.map((d) => d.data() as CheckoutItemEntity),
    collectedIn: async (ref) =>
      (await tx.get(db.collection("bills").where("aggregatedIntoBillRef", "==", ref))).docs.map(
        (d) => ({ ref: d.ref, bill: d.data() as BillEntity }),
      ),
    newRef: async (collection) => collection.doc(),
    set: (ref, data) => tx.set(ref, data),
    update: (ref, data) => tx.update(ref, data),
  };
}

/** What has to go out for a correction once it is stored. */
export interface CorrectionOutcome {
  cancelledBillIds: string[];
  replacementCheckoutIds: string[];
  replacementBillIds: string[];
  references: string[];
  revisionBillId: string | null;
  /** New bills that mail themselves (everything but Belege inside a revision). */
  topLevelBillIds: string[];
  replacementBelegIds: string[];
  /** Cancelled top-level bills without a replacement → cancellation notice. */
  noticeBillIds: string[];
}

/** What each replacement costs; the originals are checked by `correctInStore`. */
export async function priceReplacements(
  db: Firestore,
  corrections: readonly CorrectCheckoutEntry[],
  now: Timestamp,
): Promise<Map<string, PreparedReplacement>> {
  // Config reads outside the transaction (infrequently changing, not part
  // of the commit's atomicity) — same as closeExistingCheckout.
  const pricingDoc = await db.doc("config/pricing").get();
  const configFees =
    (pricingDoc.data() as { entryFees?: Record<string, Record<string, number>> } | undefined)
      ?.entryFees ?? null;
  const membershipCatalogId = await loadMembershipCatalogId(db);

  // Price each replacement outside the transaction: the same-day fee
  // waiver is a historical scan on the ORIGINAL visit's opening day (cancelled
  // checkouts drop out of its `status == "closed"` query automatically;
  // an admin-set waiver survives because the scan only adds). The
  // originals are re-read and re-guarded inside the transaction.
  const prepared = new Map<string, PreparedReplacement>();
  for (const entry of corrections) {
    if (!entry.replacement) continue;
    const snap = await db.collection("checkouts").doc(entry.checkoutId).get();
    const original = snap.data() as CheckoutEntity | undefined;
    if (!original) {
      throw new HttpsError("not-found", "Diesen Besuch gibt es nicht.");
    }
    const r = entry.replacement;
    // Same group rules as the close (CHK-52, CHK-53); the owner is the
    // original's account, with its groups as they stand now.
    const ownerId = original.userId?.id ?? null;
    const typed = resolvePersonUsageTypes(
      keepOriginalSavedPersonIds(r.persons.map((p) => toPersonEntity(db, p)), original),
      ownerId,
      await loadOwnerUsageGroups(db, ownerId),
    );
    // The original's opening day decides (ADR-0050). Only visits closed
    // before it count: a later visit waived because of the original must
    // not waive its correction back.
    const persons = await markEntryFeeWaivedToday(
      db,
      typed.persons,
      original.userId ?? null,
      original.created.toDate(),
      {
        excludeCheckoutId: entry.checkoutId,
        closedBefore: (original.closedAt ?? original.created).toDate(),
      },
    );
    const { items, summary, membershipPresent } = priceCheckoutItems({
      persons,
      usageType: typed.usageType,
      items: r.items.map((i) => toItemEntity(db, i, now)),
      configFees,
      membershipCatalogId,
      tip: r.tip,
    });
    if (membershipPresent) {
      throw new HttpsError(
        "failed-precondition",
        "Besuche mit Mitgliedschaft oder Badge können nicht korrigiert werden.",
      );
    }
    const workshops = [...new Set(items.map((i) => i.workshop))];
    prepared.set(entry.checkoutId, {
      persons,
      items,
      summary,
      usageType: typed.usageType,
      workshopsVisited: workshops.length > 0 ? workshops : original.workshopsVisited ?? [],
    });
  }
  return prepared;
}

/** Cancels, and mints the replacements. Throws `HttpsError`, whose messages name bills by number only. */
export async function correctInStore(
  store: CorrectionStore,
  db: Firestore,
  {
    reason,
    corrections,
    prepared,
    adminUid,
    now,
  }: {
    reason: string;
    corrections: readonly CorrectCheckoutEntry[];
    prepared: ReadonlyMap<string, PreparedReplacement>;
    adminUid: string;
    now: Timestamp;
  },
): Promise<CorrectionOutcome> {
  const membershipCatalogId = await loadMembershipCatalogId(db);
  // ---- reads (all before any write) ----
  const loaded: LoadedEntry[] = [];
  for (const entry of corrections) {
    const checkoutRef = db.collection("checkouts").doc(entry.checkoutId);
    const checkout = (await store.get(checkoutRef)) as CheckoutEntity | undefined;
    if (!checkout) throw new HttpsError("not-found", "Diesen Besuch gibt es nicht.");
    const items = await store.itemsOf(checkoutRef);
    if (!checkout.billRef) {
      throw new HttpsError(
        "failed-precondition",
        "Dieser Besuch hat keine Rechnung und kann nicht korrigiert werden.",
      );
    }
    const bill = (await store.get(checkout.billRef)) as BillEntity | undefined;
    if (!bill) {
      throw new HttpsError("failed-precondition", "Die Rechnung zu diesem Besuch gibt es nicht.");
    }
    loaded.push({
      checkoutId: entry.checkoutId,
      checkoutRef,
      checkout,
      items,
      billRef: checkout.billRef,
      bill,
      replacement: prepared.get(entry.checkoutId) ?? null,
    });
  }

  // The Sammelrechnung family, if any Beleg in the list is aggregated.
  const aggregateRefs = new Map<string, DocumentReference>();
  for (const l of loaded) {
    if (isCollectedBeleg(l.bill) && l.bill.aggregatedIntoBillRef) {
      aggregateRefs.set(l.bill.aggregatedIntoBillRef.path, l.bill.aggregatedIntoBillRef);
    }
  }
  if (aggregateRefs.size > 1) {
    throw new HttpsError(
      "failed-precondition",
      "Belege verschiedener Sammelrechnungen können nicht in einem Schritt korrigiert werden.",
    );
  }
  const aggregateRef = [...aggregateRefs.values()][0] ?? null;
  let aggregate: BillEntity | null = null;
  let siblings: Array<{ ref: DocumentReference; bill: BillEntity }> = [];
  if (aggregateRef) {
    aggregate = ((await store.get(aggregateRef)) as BillEntity | undefined) ?? null;
    if (!aggregate) {
      throw new HttpsError("failed-precondition", "Die Sammelrechnung zu diesem Beleg wurde nicht gefunden.");
    }
    siblings = await store.collectedIn(aggregateRef);
  }

  // ---- guards ----
  for (const l of loaded) {
    const label = refLabel(l.bill);
    if (l.checkout.status === "cancelled" || l.bill.cancelledAt) {
      throw new HttpsError("failed-precondition", `${label} wurde bereits storniert.`);
    }
    if (l.checkout.status !== "closed") {
      throw new HttpsError("failed-precondition", "Dieser Besuch ist nicht abgeschlossen.");
    }
    if (l.bill.paidAt) {
      throw new HttpsError(
        "failed-precondition",
        `${label} ist bereits bezahlt — bezahlte Rechnungen können in dieser Version nicht korrigiert werden.`,
      );
    }
    assertNotBeingPaidOnline(l.bill, label);
    if ((l.bill.source ?? "checkout") === "membership-renewal") {
      throw new HttpsError(
        "failed-precondition",
        `${label} ist eine Mitgliederbeitrags-Rechnung und kann nicht korrigiert werden.`,
      );
    }
    if (hasMembershipOrBadge(l.items, membershipCatalogId)) {
      throw new HttpsError(
        "failed-precondition",
        "Besuche mit Mitgliedschaft oder Badge können nicht korrigiert werden.",
      );
    }
  }
  if (aggregate && aggregateRef) {
    const label = refLabel(aggregate);
    if (aggregate.cancelledAt) {
      throw new HttpsError("failed-precondition", `Sammelrechnung ${label} wurde bereits storniert.`);
    }
    if (aggregate.paidAt) {
      throw new HttpsError(
        "failed-precondition",
        `Sammelrechnung ${label} ist bereits bezahlt — bezahlte Rechnungen können in dieser Version nicht korrigiert werden.`,
      );
    }
    assertNotBeingPaidOnline(aggregate, `Sammelrechnung ${label}`);
  }

  // ---- writes ----
  const revisionRef = aggregateRef ? await store.newRef(db.collection("bills"), "revision") : null;
  const cancelledPaths = new Set(loaded.map((l) => l.billRef.path));
  const replacementBelege: Array<{ ref: DocumentReference; bill: BillEntity }> = [];
  const cancelledBillIds: string[] = [];
  const replacementCheckoutIds: string[] = [];
  const replacementBillIds: string[] = [];
  const references: string[] = [];
  /** New bills that mail themselves (everything but Belege inside a revision). */
  const topLevelBillIds: string[] = [];
  const replacementBelegIds: string[] = [];
  /** Cancelled top-level bills without a replacement → cancellation notice. */
  const noticeBillIds: string[] = [];

  for (const l of loaded) {
    const isBeleg = isCollectedBeleg(l.bill);
    // Per bill, not per batch: a standalone Beleg listed next to an
    // aggregated one must stay standalone (own mail, no re-pointing).
    const insideRevision =
      isBeleg &&
      revisionRef !== null &&
      aggregateRef !== null &&
      !!l.bill.aggregatedIntoBillRef &&
      l.bill.aggregatedIntoBillRef.isEqual(aggregateRef);
    let newCheckoutRef: DocumentReference | null = null;
    let newBillRef: DocumentReference | null = null;

    if (l.replacement) {
      newCheckoutRef = await store.newRef(db.collection("checkouts"), `${l.checkoutId}/checkout`);
      newBillRef = await store.newRef(db.collection("bills"), `${l.checkoutId}/bill`);
      const r = l.replacement;
      const billing = replacementBilling(l.bill, l.checkout, r.summary.totalPrice);
      const replacementCheckout: CheckoutEntity = {
        userId: (l.checkout.userId ?? null) as DocumentReference,
        status: "closed",
        usageType: r.usageType,
        created: l.checkout.created,
        closedAt: l.checkout.closedAt ?? l.checkout.created,
        workshopsVisited: r.workshopsVisited,
        persons: r.persons,
        modifiedBy: adminUid,
        modifiedAt: now,
        firebaseUid: l.checkout.firebaseUid ?? null,
        billRef: newBillRef,
        notes: null,
        summary: r.summary,
        paymentMethod: billing.paymentMethod ?? l.checkout.paymentMethod ?? null,
        supersedesCheckoutRef: l.checkoutRef,
        supersededByCheckoutRef: null,
        cancelledAt: null,
        cancelledBy: null,
        cancellationReason: null,
        statsFlushedAt: null,
      };
      await store.set(newCheckoutRef, replacementCheckout);
      for (const [i, item] of r.items.entries()) {
        const itemRef = await store.newRef(newCheckoutRef.collection("items"), `${l.checkoutId}/${i}`);
        await store.set(itemRef, item);
      }
      // Replacements are pre-acked (copy the original's ack, else auto) so
      // onBillUpdate never sees an ack transition for them; Belege for the
      // Sammelrechnung never carry an ack.
      const ack: BillAck | null = isBeleg
        ? null
        : l.bill.paymentMethodConfirmationTime
          ? {
              time: l.bill.paymentMethodConfirmationTime,
              source: l.bill.paymentMethodConfirmationSource ?? "auto",
            }
          : { time: now, source: "auto" };
      const newBill = await allocateBillRevision(store, {
        previous: { ref: l.billRef, bill: l.bill },
        userId: l.checkout.userId ?? null,
        checkoutRefs: [newCheckoutRef],
        amount: r.summary.totalPrice,
        billRef: newBillRef,
        paymentMethod: billing.paymentMethod,
        document: billing.document,
        aggregatedIntoBillRef: insideRevision ? revisionRef : null,
        ack,
        correctionReason: reason,
        modifiedBy: adminUid,
        now,
      });
      replacementCheckoutIds.push(newCheckoutRef.id);
      replacementBillIds.push(newBillRef.id);
      references.push(refLabel(newBill));
      if (insideRevision) {
        replacementBelege.push({ ref: newBillRef, bill: newBill });
        replacementBelegIds.push(newBillRef.id);
      } else {
        topLevelBillIds.push(newBillRef.id);
      }
    } else if (!insideRevision) {
      noticeBillIds.push(l.billRef.id);
    }

    await store.update(l.checkoutRef, {
      status: "cancelled",
      cancelledAt: now,
      cancelledBy: adminUid,
      cancellationReason: reason,
      supersededByCheckoutRef: newCheckoutRef,
      statsFlushedAt: null,
      modifiedBy: adminUid,
      modifiedAt: now,
    });
    await store.update(l.billRef, {
      cancelledAt: now,
      cancelledBy: adminUid,
      cancellationReason: reason,
      supersededByBillRef: newBillRef,
      modifiedBy: adminUid,
      modifiedAt: now,
    });
    cancelledBillIds.push(l.billRef.id);
  }

  let revisionBillId: string | null = null;
  let aggregateCancelledWithoutRevision = false;
  if (aggregateRef && aggregate && revisionRef) {
    const surviving = siblings.filter(
      (s) =>
        isCollectedBeleg(s.bill) &&
        !s.bill.cancelledAt &&
        !cancelledPaths.has(s.ref.path),
    );
    const active = [...surviving, ...replacementBelege];
    if (active.length > 0) {
      const revision = await reviseSammelrechnung(store, {
        previous: { ref: aggregateRef, bill: aggregate },
        belege: active,
        billRef: revisionRef,
        reason,
        correctedBillRefs: replacementBelege.map((b) => b.ref),
        modifiedBy: adminUid,
        now,
      });
      revisionBillId = revisionRef.id;
      references.push(refLabel(revision));
    } else {
      aggregateCancelledWithoutRevision = true;
    }
    await store.update(aggregateRef, {
      cancelledAt: now,
      cancelledBy: adminUid,
      cancellationReason: reason,
      supersededByBillRef: revisionBillId ? revisionRef : null,
      modifiedBy: adminUid,
      modifiedAt: now,
    });
  }

  return {
    cancelledBillIds,
    replacementCheckoutIds,
    replacementBillIds,
    references,
    revisionBillId,
    topLevelBillIds,
    replacementBelegIds,
    noticeBillIds: aggregateCancelledWithoutRevision && aggregateRef
      ? [...noticeBillIds, aggregateRef.id]
      : noticeBillIds,
  };
}

/** Whether everything went out; the hourly retry covers the rest. */
export async function sendCorrection(outcome: CorrectionOutcome): Promise<boolean> {
  // Documents + mail, inline like monthlyBillRun: the replacement Belege
  // first (the revision mail attaches their PDFs), then every top-level
  // bill, then the cancellation notices. The pdfGeneratedAt / emailSentAt
  // locks make the race with onBillCreate idempotent; the hourly retry
  // covers anything that fails here.
  let allOut = true;
  const step = async (label: string, fn: () => Promise<boolean>) => {
    try {
      if (!(await fn())) allOut = false;
    } catch (err) {
      allOut = false;
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`correctCheckouts: ${label} threw`, { error: message });
    }
  };
  for (const id of outcome.replacementBelegIds) {
    await step(`PDF ${id}`, () => tryGeneratePdf(id));
  }
  for (const id of [
    ...outcome.topLevelBillIds,
    ...(outcome.revisionBillId ? [outcome.revisionBillId] : []),
  ]) {
    await step(`PDF ${id}`, () => tryGeneratePdf(id));
    await step(`mail ${id}`, () => trySendEmail(id));
  }
  for (const id of outcome.noticeBillIds) {
    await step(`notice ${id}`, () => trySendCancellationNotice(id));
  }
  return allOut;
}

// --- Handler --------------------------------------------------------------

export const correctCheckoutsHandler = async (
  request: CallableRequest<unknown>,
): Promise<CorrectCheckoutsResult> => {
  if (request.auth?.token?.admin !== true) {
    throw new HttpsError("permission-denied", "Admin access required");
  }
  const adminUid = request.auth.uid;
  const { reason, corrections } = parseCorrectCheckoutsRequest(request.data);

  const db = getFirestore();
  const now = Timestamp.now();

  // Priced outside the transaction, which reads and checks the originals anew.
  const prepared = await priceReplacements(db, corrections, now);
  const outcome = await db.runTransaction((tx) =>
    correctInStore(transactionStore(tx, db), db, { reason, corrections, prepared, adminUid, now }),
  );

  logger.info("correctCheckouts: committed", {
    adminUid,
    corrections: corrections.length,
    cancelledBillIds: outcome.cancelledBillIds,
    replacementBillIds: outcome.replacementBillIds,
    revisionBillId: outcome.revisionBillId,
  });

  await sendCorrection(outcome);

  return {
    cancelledBillIds: outcome.cancelledBillIds,
    replacementCheckoutIds: outcome.replacementCheckoutIds,
    replacementBillIds: outcome.replacementBillIds,
    revisionBillId: outcome.revisionBillId,
    references: outcome.references,
  };
};
