// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Canonical typed builders for every Firestore reference the web apps
 * touch. New code MUST go through these — string-path Firestore access
 * is no longer allowed (see ADR-0011 and CLAUDE.md).
 *
 * Each builder returns a `DocumentReference<T>` / `CollectionReference<T>`
 * narrowed to the matching `*Doc` interface from `firestore-entities.ts`.
 * No Firestore `withConverter` is attached — runtime data already matches
 * the wire shape; the generic only exists to give the React hooks and the
 * `useFirestoreMutation` API real type inference.
 */

import {
  collection,
  collectionGroup,
  doc,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
  type Query,
} from "firebase/firestore"

import type {
  AuditLogDoc,
  BillDoc,
  CatalogItemDoc,
  CatalogReferencesDoc,
  ClientsConfigDoc,
  CourseLinkDoc,
  CheckoutDoc,
  CheckoutItemDoc,
  FeatureFlagsDoc,
  ConfigDoc,
  DeviceStatusDoc,
  GreetingIllustrationDoc,
  GreetingRuleDoc,
  GreetingSettingsDoc,
  GreetingWeatherDoc,
  MachineDoc,
  MachineReportDoc,
  MacoDoc,
  MembershipDoc,
  MembershipInviteDoc,
  OperationsLogDoc,
  PaymentImportDoc,
  PermissionDoc,
  PrintJobDoc,
  PriceListDoc,
  PricingConfigDoc,
  SavedPersonDoc,
  TokenDoc,
  UsageMachineDoc,
  UserDoc,
} from "./firestore-entities"

// ── users ────────────────────────────────────────────────────────────────

export function usersCollection(db: Firestore): CollectionReference<UserDoc> {
  return collection(db, "users") as CollectionReference<UserDoc>
}

export function userRef(db: Firestore, id: string): DocumentReference<UserDoc> {
  return doc(db, "users", id) as DocumentReference<UserDoc>
}

/**
 * Every course's participant links (`courses/{offerId}/links/{participantId}`,
 * #842) as one collection group; admin-readable (ADM-18).
 */
export function courseLinksGroup(db: Firestore): Query<CourseLinkDoc> {
  return collectionGroup(db, "links") as Query<CourseLinkDoc>
}

export function savedPersonsCollection(
  db: Firestore,
  userId: string,
): CollectionReference<SavedPersonDoc> {
  return collection(
    db,
    "users",
    userId,
    "savedPersons",
  ) as CollectionReference<SavedPersonDoc>
}

export function savedPersonRef(
  db: Firestore,
  userId: string,
  savedPersonId: string,
): DocumentReference<SavedPersonDoc> {
  return doc(
    db,
    "users",
    userId,
    "savedPersons",
    savedPersonId,
  ) as DocumentReference<SavedPersonDoc>
}

// ── machine ──────────────────────────────────────────────────────────────

export function machinesCollection(
  db: Firestore,
): CollectionReference<MachineDoc> {
  return collection(db, "machine") as CollectionReference<MachineDoc>
}

export function machineRef(
  db: Firestore,
  id: string,
): DocumentReference<MachineDoc> {
  return doc(db, "machine", id) as DocumentReference<MachineDoc>
}

// ── machine_reports ──────────────────────────────────────────────────────

export function machineReportsCollection(
  db: Firestore,
): CollectionReference<MachineReportDoc> {
  return collection(
    db,
    "machine_reports",
  ) as CollectionReference<MachineReportDoc>
}

export function machineReportRef(
  db: Firestore,
  id: string,
): DocumentReference<MachineReportDoc> {
  return doc(db, "machine_reports", id) as DocumentReference<MachineReportDoc>
}

// ── permission ───────────────────────────────────────────────────────────

export function permissionsCollection(
  db: Firestore,
): CollectionReference<PermissionDoc> {
  return collection(db, "permission") as CollectionReference<PermissionDoc>
}

export function permissionRef(
  db: Firestore,
  id: string,
): DocumentReference<PermissionDoc> {
  return doc(db, "permission", id) as DocumentReference<PermissionDoc>
}

// ── tokens ───────────────────────────────────────────────────────────────

export function tokensCollection(
  db: Firestore,
): CollectionReference<TokenDoc> {
  return collection(db, "tokens") as CollectionReference<TokenDoc>
}

export function tokenRef(
  db: Firestore,
  id: string,
): DocumentReference<TokenDoc> {
  return doc(db, "tokens", id) as DocumentReference<TokenDoc>
}

// ── maco ─────────────────────────────────────────────────────────────────

export function macosCollection(db: Firestore): CollectionReference<MacoDoc> {
  return collection(db, "maco") as CollectionReference<MacoDoc>
}

export function macoRef(
  db: Firestore,
  id: string,
): DocumentReference<MacoDoc> {
  return doc(db, "maco", id) as DocumentReference<MacoDoc>
}

// ── device status ────────────────────────────────────────────────────────

/** Every device's status doc (maco/gateways/kiosks), admin-only. */
export function deviceStatusGroup(db: Firestore): Query<DeviceStatusDoc> {
  return collectionGroup(db, "status") as Query<DeviceStatusDoc>
}

// ── catalog ──────────────────────────────────────────────────────────────

export function catalogCollection(
  db: Firestore,
): CollectionReference<CatalogItemDoc> {
  return collection(db, "catalog") as CollectionReference<CatalogItemDoc>
}

export function catalogRef(
  db: Firestore,
  id: string,
): DocumentReference<CatalogItemDoc> {
  return doc(db, "catalog", id) as DocumentReference<CatalogItemDoc>
}

// ── price_lists ──────────────────────────────────────────────────────────

export function priceListsCollection(
  db: Firestore,
): CollectionReference<PriceListDoc> {
  return collection(db, "price_lists") as CollectionReference<PriceListDoc>
}

export function priceListRef(
  db: Firestore,
  id: string,
): DocumentReference<PriceListDoc> {
  return doc(db, "price_lists", id) as DocumentReference<PriceListDoc>
}

// ── usage_machine ────────────────────────────────────────────────────────

export function usageMachineCollection(
  db: Firestore,
): CollectionReference<UsageMachineDoc> {
  return collection(db, "usage_machine") as CollectionReference<UsageMachineDoc>
}

export function usageMachineRef(
  db: Firestore,
  id: string,
): DocumentReference<UsageMachineDoc> {
  return doc(db, "usage_machine", id) as DocumentReference<UsageMachineDoc>
}

// ── checkouts ────────────────────────────────────────────────────────────

export function checkoutsCollection(
  db: Firestore,
): CollectionReference<CheckoutDoc> {
  return collection(db, "checkouts") as CollectionReference<CheckoutDoc>
}

export function checkoutRef(
  db: Firestore,
  id: string,
): DocumentReference<CheckoutDoc> {
  return doc(db, "checkouts", id) as DocumentReference<CheckoutDoc>
}

export function checkoutItemsCollection(
  db: Firestore,
  checkoutId: string,
): CollectionReference<CheckoutItemDoc> {
  return collection(
    db,
    "checkouts",
    checkoutId,
    "items",
  ) as CollectionReference<CheckoutItemDoc>
}

export function checkoutItemRef(
  db: Firestore,
  checkoutId: string,
  itemId: string,
): DocumentReference<CheckoutItemDoc> {
  return doc(
    db,
    "checkouts",
    checkoutId,
    "items",
    itemId,
  ) as DocumentReference<CheckoutItemDoc>
}

// ── bills ────────────────────────────────────────────────────────────────

export function billsCollection(db: Firestore): CollectionReference<BillDoc> {
  return collection(db, "bills") as CollectionReference<BillDoc>
}

export function billRef(
  db: Firestore,
  id: string,
): DocumentReference<BillDoc> {
  return doc(db, "bills", id) as DocumentReference<BillDoc>
}

// ── config ───────────────────────────────────────────────────────────────

export function configCollection(
  db: Firestore,
): CollectionReference<ConfigDoc> {
  return collection(db, "config") as CollectionReference<ConfigDoc>
}

export function configRef(
  db: Firestore,
  id: string,
): DocumentReference<ConfigDoc> {
  return doc(db, "config", id) as DocumentReference<ConfigDoc>
}

/** Typed handle to the singleton `config/pricing` document. */
export function pricingConfigRef(
  db: Firestore,
): DocumentReference<PricingConfigDoc> {
  return doc(db, "config", "pricing") as DocumentReference<PricingConfigDoc>
}

/** Typed handle to the singleton `config/clients` document (#845). */
export function clientsConfigRef(
  db: Firestore,
): DocumentReference<ClientsConfigDoc> {
  return doc(db, "config", "clients") as DocumentReference<ClientsConfigDoc>
}

/** Typed handle to the singleton `config/catalog-references` document. */
export function catalogReferencesRef(
  db: Firestore,
): DocumentReference<CatalogReferencesDoc> {
  return doc(
    db,
    "config",
    "catalog-references",
  ) as DocumentReference<CatalogReferencesDoc>
}

/** Typed handle to the singleton `config/flags` document (ADR-0058). */
export function featureFlagsRef(
  db: Firestore,
): DocumentReference<FeatureFlagsDoc> {
  return doc(db, "config", "flags") as DocumentReference<FeatureFlagsDoc>
}

/** Typed handle to the singleton `config/paymentImport` document. */
export function paymentImportRef(
  db: Firestore,
): DocumentReference<PaymentImportDoc> {
  return doc(db, "config", "paymentImport") as DocumentReference<PaymentImportDoc>
}

/** Typed handle to the singleton `config/greetings` document (#872). */
export function greetingSettingsRef(
  db: Firestore,
): DocumentReference<GreetingSettingsDoc> {
  return doc(db, "config", "greetings") as DocumentReference<GreetingSettingsDoc>
}

/** Typed handle to the singleton `config/greetingWeather` document (#872). */
export function greetingWeatherRef(
  db: Firestore,
): DocumentReference<GreetingWeatherDoc> {
  return doc(db, "config", "greetingWeather") as DocumentReference<GreetingWeatherDoc>
}

// ── kiosk greetings (#872) ───────────────────────────────────────────────

export function greetingRulesCollection(
  db: Firestore,
): CollectionReference<GreetingRuleDoc> {
  return collection(db, "greeting_rules") as CollectionReference<GreetingRuleDoc>
}

export function greetingRuleRef(
  db: Firestore,
  id: string,
): DocumentReference<GreetingRuleDoc> {
  return doc(db, "greeting_rules", id) as DocumentReference<GreetingRuleDoc>
}

export function greetingIllustrationsCollection(
  db: Firestore,
): CollectionReference<GreetingIllustrationDoc> {
  return collection(
    db,
    "greeting_illustrations",
  ) as CollectionReference<GreetingIllustrationDoc>
}

export function greetingIllustrationRef(
  db: Firestore,
  id: string,
): DocumentReference<GreetingIllustrationDoc> {
  return doc(
    db,
    "greeting_illustrations",
    id,
  ) as DocumentReference<GreetingIllustrationDoc>
}

// ── memberships ──────────────────────────────────────────────────────────

export function membershipsCollection(
  db: Firestore,
): CollectionReference<MembershipDoc> {
  return collection(db, "memberships") as CollectionReference<MembershipDoc>
}

export function membershipRef(
  db: Firestore,
  id: string,
): DocumentReference<MembershipDoc> {
  return doc(db, "memberships", id) as DocumentReference<MembershipDoc>
}

export function membershipInvitesCollection(
  db: Firestore,
  membershipId: string,
): CollectionReference<MembershipInviteDoc> {
  return collection(
    db,
    "memberships",
    membershipId,
    "invites",
  ) as CollectionReference<MembershipInviteDoc>
}

export function membershipInviteRef(
  db: Firestore,
  membershipId: string,
  inviteId: string,
): DocumentReference<MembershipInviteDoc> {
  return doc(
    db,
    "memberships",
    membershipId,
    "invites",
    inviteId,
  ) as DocumentReference<MembershipInviteDoc>
}

// ── audit_log ────────────────────────────────────────────────────────────

export function auditLogCollection(
  db: Firestore,
): CollectionReference<AuditLogDoc> {
  return collection(db, "audit_log") as CollectionReference<AuditLogDoc>
}

// ── operations_log ───────────────────────────────────────────────────────

export function operationsLogCollection(
  db: Firestore,
): CollectionReference<OperationsLogDoc> {
  return collection(db, "operations_log") as CollectionReference<OperationsLogDoc>
}

// ── printJobs ────────────────────────────────────────────────────────────

export function printJobsCollection(
  db: Firestore,
): CollectionReference<PrintJobDoc> {
  return collection(db, "printJobs") as CollectionReference<PrintJobDoc>
}

export function printJobRef(
  db: Firestore,
  id: string,
): DocumentReference<PrintJobDoc> {
  return doc(db, "printJobs", id) as DocumentReference<PrintJobDoc>
}

// ── helpers ──────────────────────────────────────────────────────────────

/** Extract the document ID from a DocumentReference or path string. */
export function refId(
  ref: DocumentReference | { id: string } | string,
): string {
  if (typeof ref === "string") return ref.split("/").pop() ?? ref
  return ref.id
}
