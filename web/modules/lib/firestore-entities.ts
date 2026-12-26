// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Single source of truth for the Firestore document shapes used by the web
 * apps. Every collection has:
 *   - an exported `*Doc` interface describing the wire format
 *   - a `*Doc` builder in `firestore-helpers.ts` that returns a typed
 *     `DocumentReference<*Doc>` / `CollectionReference<*Doc>`
 *
 * The shape mirrors `firestore/schema.jsonc`. Whenever the schema changes,
 * update both files together — the schema is the canonical contract and
 * these types are how the app reads/writes against it.
 */

import type {
  DocumentReference,
  Timestamp,
} from "firebase/firestore"

import type {
  BillDocumentType,
  CatalogVariant,
  DiscountLevel,
  FeatureFlagValues,
  GreetingIllustration,
  GreetingRule,
  GreetingSettings,
  ItemType,
  PaidVia,
  PaymentMethod,
  PermissionGrants,
  PricingModel,
  UsageGroup,
  WeatherMeasurement,
} from "@oww/shared"
export type {
  CatalogVariant,
  DiscountLevel,
  ItemType,
  PaidVia,
  PaymentMethod,
  PricingModel,
  VariantPrice,
} from "@oww/shared"

// ── Cross-cutting ────────────────────────────────────────────────────────

/**
 * Audit fields automatically stamped by `useFirestoreMutation` on every
 * write. Optional on the read side because legacy/seeded docs may predate
 * the wrapper.
 */
export interface AuditFields {
  modifiedBy?: string | null
  modifiedAt?: Timestamp
}

// ── users ────────────────────────────────────────────────────────────────

export interface BillingAddressDoc {
  company: string
  street: string
  zip: string
  city: string
}

/**
 * Wire-format user document. Doc id == Firebase Auth UID. The rich
 * application-side `UserDoc` (with derived `name`, resolved
 * `permissions: string[]`) lives in `auth.tsx` and is built from this.
 *
 * Legacy login-less family members (ADR-0029; no longer created, ADR-0048)
 * have `email: null` and a Firebase Auth user with no sign-in credentials.
 */
export interface UserDoc extends AuditFields {
  created?: Timestamp
  email: string | null
  firstName: string
  lastName: string
  /** Optional contact phone — captured for everyone, never required. */
  phone?: string | null
  /**
   * Grants keyed by permission id (#843) — read through
   * `heldPermissionIds` / `grantedPermissionIds` / `permissionGrantOf`
   * (@oww/shared). Written only by functions. The ref list is the shape from
   * before scripts/migrate-permission-grants.ts.
   */
  permissions:
    | PermissionGrants<DocumentReference, Timestamp>
    | DocumentReference<PermissionDoc>[]
  roles: string[]
  termsAcceptedAt?: Timestamp | null
  userType?: "erwachsen" | "kind" | "firma"
  // Denormalized pointer to the user's single active membership. `null` when
  // the user is not a member. The server re-validates `validUntil > now`
  // before granting the member discount, so a stale denorm only ever costs
  // a brief extra read.
  activeMembership?: DocumentReference<MembershipDoc> | null
  /**
   * The Workspace groups the account is in (ADR-0053), written only by the
   * `syncUsageGroups` job: which of Freiwilligengruppe / Interne Nutzung it
   * may claim. Absent = neither.
   */
  usageGroups?: UsageGroup[]
  /** Feature flags of this account alone (ADR-0058); written only by setUserFeatureFlag. */
  featureFlags?: FeatureFlagValues
  /**
   * Postal address. Required for every registered user (street/zip/city);
   * `company` is only set for `userType === "firma"`. Stored under the
   * historic `billingAddress` key so existing reads keep working.
   */
  billingAddress?: BillingAddressDoc | null
  /** edoobox admin id: a course leader (#842); written only by setEdooboxLeader. */
  edooboxLeaderId?: string
  /** Last membership the kiosk greeting celebrated (#872); function-written. */
  celebratedMembershipId?: string
}

// ── users/{uid}/savedPersons ─────────────────────────────────────────────

/**
 * A person the account holder checks in with now and then, offered under
 * "Person hinzufügen" (issue #605). Only name and user type — never the
 * usage type. Create and delete only; owned by the account, not the
 * membership.
 */
export interface SavedPersonDoc extends AuditFields {
  firstName: string
  lastName: string
  userType: "erwachsen" | "kind"
  createdAt: Timestamp
}

// ── permission ───────────────────────────────────────────────────────────

export interface PermissionDoc extends AuditFields {
  name: string
  description?: string | null
  created?: Timestamp
}

// ── machine ──────────────────────────────────────────────────────────────

/**
 * Admin block on a machine. Absent/null = frei. `kind` distinguishes a
 * defect ("problem") from planned "maintenance" so the list can show the
 * right status. Set/cleared from the admin machine page; the terminal
 * denies sessions on blocked machines.
 */
export interface MachineBlockedDoc {
  kind: "problem" | "maintenance"
  note: string | null
  /** Display name of the admin who blocked — shown as "durch …". */
  byName: string | null
  at: Timestamp
}

export interface MachineDoc extends AuditFields {
  name: string
  workshop?: string
  checkoutTemplateId?: DocumentReference<CatalogItemDoc>
  requiredPermission: DocumentReference<PermissionDoc>[]
  maco?: DocumentReference<MacoDoc> | null
  control?: Record<string, unknown>
  blocked?: MachineBlockedDoc | null
}

// ── machine_reports ──────────────────────────────────────────────────────

/**
 * User-submitted machine issue report ("Meldung"). Members file these
 * (rules: public create); admins triage them on the machine page and
 * mark them done. `userId` is set for signed-in reporters, otherwise the
 * free-text `reporterName` (or neither, for anonymous kiosk reports).
 */
export interface MachineReportDoc {
  machine: DocumentReference<MachineDoc>
  message: string
  userId?: DocumentReference<UserDoc> | null
  reporterName?: string | null
  created: Timestamp
  status: "open" | "done"
  resolvedAt?: Timestamp | null
}

// ── maco ─────────────────────────────────────────────────────────────────

export interface MacoDoc extends AuditFields {
  name: string
  hwRevision?: string | null
}

// ── device status (ADR-0045 phase 2c) ───────────────────────────────────
// maco/{id}/status/current, gateways/{id}/status/current,
// kiosks/{id}/status/current — written only by the functions, admin-read.

export interface DeviceStatusDoc {
  kind: "maco" | "gateways" | "kiosks"
  deviceId: string
  version: string | null
  online: boolean
  since: Timestamp
  bootedAt: Timestamp | null
  resetReason: string | null
  bootCount: number | null
  firstSeen: Timestamp
  lastSeen: Timestamp
  /** Terminals: the gateway that reported them. */
  gatewayId?: string
  /** Gateways: terminal ids last reported online. */
  terminals?: string[]
}

// ── tokens ───────────────────────────────────────────────────────────────

export interface TokenDoc extends AuditFields {
  userId: DocumentReference<UserDoc>
  registered?: Timestamp
  deactivated?: Timestamp | null
  label?: string
  lastSdmCounter?: number
  /** When the badge first reached the kiosk's greeting screen (#872); function-written. */
  firstGreetedAt?: Timestamp
}

// ── usage_machine ────────────────────────────────────────────────────────

export interface UsageMachineDoc extends AuditFields {
  userId: DocumentReference<UserDoc>
  authenticationId?: DocumentReference | null
  machine: DocumentReference<MachineDoc>
  startTime?: Timestamp
  endTime?: Timestamp
  endReason?: string | null
  /** In-use time reported by a sensed machine (MAC-10). */
  activeSeconds?: number
  /** Billed time, frozen at upload; absent on legacy records. Read via `billedSecondsOf`. */
  billableSeconds?: number
  checkoutItemRef?: DocumentReference<CheckoutItemDoc> | null
  /** Old records only: never billed, as it arrived after a verified payment priced the checkout. */
  notBilledReason?: "after_verified_payment"
  workshop?: string
}

// ── catalog ──────────────────────────────────────────────────────────────

// PricingModel, DiscountLevel, VariantPrice, and CatalogVariant are
// re-exported from `@oww/shared` at the top of this file — they live there
// because both functions and the (future) printer-encoder package consume
// them, and they have no firebase SDK coupling.

export interface CatalogItemDoc extends AuditFields {
  code: string
  name: string
  /**
   * Curated label fields from Mario's pricelist (`Etikett Name` /
   * `Etikett Mass`), stored verbatim for the label printer (#313/#314). The
   * display `name` is composed from these on import. Absent on items not sourced
   * from the pricelist import.
   */
  labelName?: string
  labelMass?: string
  workshops: string[]
  /**
   * Root-to-leaf category path. Free-form values, not pre-registered;
   * queryable with `array-contains` at any depth. The picker derives the
   * chip tree from the values present among items in the current scope.
   */
  category: string[]
  active: boolean
  userCanAdd: boolean
  /**
   * What this item is, for billing-section bucketing (issue #105). Absent
   * means `material`. Machine catalog items (manual-hour entry / NFC usage)
   * carry `machine`.
   */
  type?: ItemType
  description?: string | null
  /**
   * The full list of purchase options. `variants[0]` is the canonical base
   * (used silently when there's only one, and by auto-bill flows). For
   * makerspace laser stock the extra entries are the cut-to-size options,
   * each fully priced. The importer expands these from the workbook's
   * `Varianten` sheet at import time (`base × factor`) — nothing is derived
   * at read time, so the picker reads `variants` directly.
   */
  variants: CatalogVariant[]
}

// ── price_lists ──────────────────────────────────────────────────────────

/**
 * NOTE: `items` is a list of plain catalog document IDs (strings), not
 * `DocumentReference`s. This is intentional — Firestore's `documentId()`
 * `in` query requires raw IDs, and we materialize the catalog items via
 * that query. See firestore/schema.jsonc.
 */
export interface PriceListDoc extends AuditFields {
  name: string
  items: string[]
  active: boolean
  /**
   * When the PDF was last generated. Compared against the listed catalog
   * items' `modifiedAt` to flag the printed Aushang as "veraltet".
   * Absent on lists never generated.
   */
  generatedAt?: Timestamp | null
}

// ── checkouts ────────────────────────────────────────────────────────────

export interface CheckoutPersonDoc {
  /**
   * Which line this is, on every device (#872): written by the checkout app
   * while the checkout is open. Not on lines the server or an older app
   * wrote, nor on closed checkouts.
   */
  lineId?: string
  name: string
  email: string
  userType: "erwachsen" | "kind" | "firma"
  billingAddress?: BillingAddressDoc
  // Only ever set on the checkout owner's own line (ADR-0048); older
  // checkouts may link a login-less family member (ADR-0029).
  userRef?: DocumentReference<UserDoc> | null
  /** Already paid the daily usage fee earlier the same business day (issue #268). */
  entryFeeWaivedToday?: boolean
  /**
   * The person's own usage type, chosen on the check-in (issue #605). Older
   * checkouts lack it; readers fall back to the checkout's `usageType`.
   */
  usageType?: CheckoutUsageType
  /** The saved person this line was added from (`users/{owner}/savedPersons`, issue #605). */
  savedPersonId?: string
}

export interface CheckoutSummaryDoc {

  /** Net amount actually billed (raw sections minus the usage discount). */
  totalPrice: number
  /**
   * Raw (pre-discount) section amounts. The usage-type discount is applied
   * on top (see {@link discountAmount}); storing raw lets the invoice
   * re-render the standard prices with a per-section "waived" note instead
   * of silently showing zero (issue #284). No legacy data to migrate.
   */
  entryFees: number
  machineCost: number
  materialCost: number
  tip: number
  /**
   * Total discount waived by the usage type, i.e.
   * `(entryFees + machineCost + materialCost + tip) - totalPrice`.
   * Zero for `regular`. Stored so downstream consumers don't have to
   * re-derive the multiplier table. Issue #284.
   */
  discountAmount?: number
}

export type CheckoutUsageType =
  | "regular"
  | "ermaessigt"
  | "materialbezug"
  | "intern"
  | "hangenmoos"
  | "volunteering"

export interface CheckoutDoc extends AuditFields {
  userId: DocumentReference<UserDoc> | null
  // "cancelled" (ADR-0042): an admin voided this closed visit; the doc stays
  // as the as-billed record and the corrected re-issue is a NEW closed
  // checkout (`supersededByCheckoutRef`). `status == "closed"` queries
  // exclude cancelled visits automatically. Or its own person cancelled it
  // while it was open and empty (#872): then it has no bill and no closedAt.
  // "awaiting_payment" (#812, server-only): a payment was approved, at the
  // Wallee terminal or online, and Wallee hasn't confirmed the money — no bill, no closedAt, no summary
  // yet, and not the person's open checkout any more.
  status: "open" | "awaiting_payment" | "closed" | "cancelled"
  /** The approved attempt while awaiting payment (#812). */
  terminalApproval?: { attempt: number; reportedAt: Timestamp } | null
  /**
   * Priced terminal attempts by number (ADR-0051); the approved one's amount
   * is what is due, its persons and usage type what was charged.
   */
  terminalAttempts?: Record<
    string,
    {
      amount: number
      reference: string
      usageType?: CheckoutUsageType
      persons?: CheckoutDoc["persons"]
    }
  > | null
  /**
   * Priced online attempts by number (ADR-0056), function-written. How a
   * payment stands is `checkWebPayment`'s answer; until that is in, the
   * amount is shown from here. An approved one says what was charged.
   */
  webAttempts?: Record<
    string,
    {
      amount: number
      reference: string
      transactionId: number | null
      createdAt: Timestamp
      openedAt?: Timestamp
      usageType?: CheckoutUsageType
      persons?: CheckoutDoc["persons"]
    }
  >
  webAttemptCount?: number
  /** The online attempt approved while awaiting payment (ADR-0056). */
  webApproval?: { attempt: number; reportedAt: Timestamp } | null
  cancelledAt?: Timestamp | null
  cancelledBy?: string | null
  cancellationReason?: string | null
  supersededByCheckoutRef?: DocumentReference<CheckoutDoc> | null
  supersedesCheckoutRef?: DocumentReference<CheckoutDoc> | null

  /**
   * The visit's usage type. Since issue #605 derived from the persons'
   * types (`deriveVisitUsageType`) and re-derived by the server on close;
   * it decides machine time and material. `materialbezug` — nobody works
   * in the workshop — marks a purchase-only checkout (CHK-9, `isPurchaseOnly`).
   */
  usageType: CheckoutUsageType | string
  created: Timestamp
  workshopsVisited: string[]
  persons: CheckoutPersonDoc[]
  /**
   * Firebase Auth UID of the user who created this checkout. Set to
   * `request.auth.uid` for every client-side create (anonymous OR
   * signed-in Firebase Auth). Stable across the doc's lifetime (unlike
   * `modifiedBy`, which tracks the last writer) so the cleanup job can
   * pair an expired anon auth user with the checkouts they created.
   * Null only for system / admin-SDK writes. Issue #318.
   */
  firebaseUid?: string | null
  billRef?: DocumentReference<BillDoc> | null
  closedAt?: Timestamp
  notes?: string | null
  summary?: CheckoutSummaryDoc
  /**
   * Customer's last-selected payment method on the Bezahlen step. Written
   * fire-and-forget on every tab click so the workshop has a record of what
   * the user intended even when they leave without committing. The commit-
   * time ack itself lives on the bill (paymentMethodConfirmationTime /
   * paymentMethodConfirmationSource).
   */
  paymentMethod?: PaymentMethod | null
  /**
   * Server-only: one Timestamp per stale-open-checkout reminder email sent
   * (#531). Written exclusively by the `staleCheckoutReminders` cron; client
   * writes are denied in firestore.rules so a user can't self-mute reminders.
   */
  remindersSent?: Timestamp[]
}

export interface CheckoutItemDoc extends AuditFields {
  workshop: string
  description: string
  origin: "nfc" | "manual" | "qr"
  /**
   * Billing-section classification (issue #105). Absent means `material`.
   * Authoritative for machine-vs-material bucketing — see `isMachineItem`.
   */
  type?: ItemType
  catalogId: DocumentReference<CatalogItemDoc> | null
  /** Matches catalog.variants[i].id when catalogId is set; null for ad-hoc origin="manual" / "qr". */
  variantId?: string | null
  created: Timestamp
  quantity: number
  unitPrice: number
  totalPrice: number
  formInputs?: { quantity: number; unit: string }[] | null
  pricingModel?: PricingModel | string | null
  /**
   * Self-service badge purchase (server-written ONLY — firestore.rules deny
   * these fields on client writes): the tapped badge's token id, carried on
   * the line item until checkout close associates `tokens/{tokenId}` with
   * the checkout's user.
   */
  tokenId?: string
  /** SDM counter of the purchase tap; stamped into the token doc at association. */
  badgeSdmCounter?: number
}

// ── bills ────────────────────────────────────────────────────────────────

export interface BillDoc extends AuditFields {
  userId: DocumentReference<UserDoc>
  checkouts: DocumentReference<CheckoutDoc>[]
  referenceNumber: number
  amount: number
  currency: string
  storagePath: string | null
  created: Timestamp
  paidAt?: Timestamp | null
  paidVia?: PaidVia | null
  pdfGeneratedAt?: Timestamp | null
  emailSentAt?: Timestamp | null
  paymentMethodConfirmationTime?: Timestamp | null
  paymentMethodConfirmationSource?: "user" | "auto" | "terminal" | "online" | null
  walleeTransactionId?: number | null
  walleeReceiptText?: string | null
  // The committed payment method and the document (ADR-0052). Missing on
  // bills minted before it — read them through the `@oww/shared` resolvers
  // (`isCollectedBeleg`, `billDocumentOf`), never directly. Mirrors
  // `BillEntity` in functions/src/invoice/types.ts.
  paymentMethod?: PaymentMethod | null
  document?: BillDocumentType
  // Legacy queue marker ("beleg" = for the Sammelrechnung), read only by
  // the resolvers' fallback.
  kind?: "invoice" | "beleg"
  // Set on a Beleg for the Sammelrechnung once monthlyBillRun has folded it
  // into a Sammelrechnung. Mirrors `BillEntity.aggregatedIntoBillRef`.
  aggregatedIntoBillRef?: DocumentReference<BillDoc> | null
  // Origin discriminator (issue #323). Missing value is treated as
  // "checkout" so legacy docs migrate-free.
  source?: "checkout" | "membership-renewal"
  // --- Cancellation / corrected re-issue (ADR-0042). Server-only; mirrors
  // BillEntity in functions/src/invoice/types.ts. `referenceNumber` is
  // base × 10 + revision digit — always render through formatBillReference.
  cancelledAt?: Timestamp | null
  cancelledBy?: string | null
  cancellationReason?: string | null
  supersededByBillRef?: DocumentReference<BillDoc> | null
  supersedesBillRef?: DocumentReference<BillDoc> | null
  correctionReason?: string | null
  correctedBillRefs?: DocumentReference<BillDoc>[] | null
  cancellationNoticeSentAt?: Timestamp | null
}


// ── memberships ──────────────────────────────────────────────────────────

export type MembershipType = "single" | "family"
export type MembershipStatus = "active" | "expired" | "cancelled"

export interface MembershipDoc extends AuditFields {
  type: MembershipType
  status: MembershipStatus
  lastPaidAt: Timestamp | null
  validUntil: Timestamp
  ownerUserId: DocumentReference<UserDoc>
  members: DocumentReference<UserDoc>[]
  paymentCheckouts: DocumentReference<CheckoutDoc>[]
  // Annual auto-renewal flag (issue #323). Missing value is treated as
  // true so legacy docs keep renewing until explicitly cancelled.
  autoRenew?: boolean
  // Open renewal bill while a renewal invoice is outstanding; cleared to
  // null once the renewal is paid.
  pendingRenewalBill?: DocumentReference<BillDoc> | null
  notes?: string | null
  created?: Timestamp
  createdBy?: string | null
}

export type MembershipInviteStatus =
  | "pending"
  | "accepted"
  | "rejected"
  | "revoked"

export interface MembershipInviteDoc {
  email: string
  status: MembershipInviteStatus
  invitedAt: Timestamp
  invitedBy: DocumentReference<UserDoc>
  resolvedAt: Timestamp | null
  resolvedUserId?: DocumentReference<UserDoc> | null
  // Firestore TTL field — auto-delete pending/rejected/revoked invites after
  // 30 days. Cleared/never set on accepted invites we want to retain.
  ttlAt: Timestamp
}

// ── audit_log ────────────────────────────────────────────────────────────

export interface AuditLogDoc {
  collection: string
  docId: string
  operation: "create" | "update" | "delete"
  actorUid: string | null
  before?: Record<string, unknown> | null
  after?: Record<string, unknown> | null
  timestamp: Timestamp
}

// ── printJobs ────────────────────────────────────────────────────────────

export type PrintJobStatus = "queued" | "printing" | "done" | "error"

/**
 * Label print job. The admin web app renders the label and builds the
 * Brother raster bytes client-side, then writes one of these as `queued`.
 * The on-LAN gateway (maco_gateway) watches for queued jobs via a Firestore
 * listener, sends the bytes to the printer, and writes the terminal
 * `status` (+ German `error` on failure) back, which the admin UI awaits.
 * See ADR / the printing-via-gateway plan. Auto-deleted via the `ttlAt`
 * TTL policy declared in firestore.indexes.json.
 */
export interface PrintJobDoc {
  /** base64-encoded Brother raster job (`buildRasterJob` output). */
  bytesB64: string
  /** Tape width used to build the job, e.g. "18mm". Informational. */
  tape: string
  status: PrintJobStatus
  /** German printer error (ported `parseStatus`) when status == "error". */
  error?: string | null
  /** Firebase Auth UID of the admin who enqueued the job. */
  createdBy: string
  createdAt: Timestamp
  /** Firestore TTL field — auto-delete ~1h after creation. */
  ttlAt: Timestamp
}

// ── operations_log ───────────────────────────────────────────────────────

export interface OperationsLogDoc {
  collection: string
  docId: string
  operation: string
  severity: "error" | "warning"
  message: string
  timestamp: Timestamp
}

// ── config (config/pricing) ──────────────────────────────────────────────

export interface PricingEntryFees {
  erwachsen: Record<string, number>
  kind: Record<string, number>
  firma: Record<string, number>
}

export interface WorkshopConfigEntry {
  label: string
  order: number
  /**
   * Catalog IDs shown with an always-visible hours input in this
   * workshop's machine section on the cost step, while no MaCo is deployed
   * (issue #105). References, not embedded prices — the catalog stays the
   * source of truth for label/price/type.
   */
  pinnedMachines?: string[]
}

export interface PricingLabels {
  units: Record<string, string>
  discounts: Record<DiscountLevel, string>
}

/**
 * Doc at `config/pricing`. The "config" collection is open-ended; right
 * now we only read this single doc, so the broader doc type is just an
 * alias.
 */
export interface PricingConfigDoc extends AuditFields {
  entryFees: PricingEntryFees
  workshops: Record<string, WorkshopConfigEntry>
  labels: PricingLabels
  slaLayerPrice: Record<DiscountLevel, number>
}

/**
 * Doc at `config/clients` (#845). `minVersion` is the oldest web-app release
 * allowed to run: an older app shows its reload screen and the dispatchers
 * refuse its calls. Set by `scripts/deploy/set-min-client-version.ts`;
 * absent or null = no minimum.
 */
export interface ClientsConfigDoc {
  minVersion?: string | null
}

/**
 * Doc at `config/catalog-references`. Singleton lookup table for catalog
 * items referenced by production code. The seed writes this alongside
 * the catalog itself; ops can rebind a reference to a fresh catalog doc
 * (e.g. mid-year membership-price change with a new active SKU) without
 * a code deploy. Mirrors how `config/pricing` decouples fee values from
 * code today.
 *
 */
export interface CatalogReferencesDoc extends AuditFields {
  /** The Mitgliedschaft catalog item (variants: "single", "family"). */
  membership: DocumentReference<CatalogItemDoc>
  /** The NFC-Badge catalog item (variants: "standard", "gratis"). */
  badge?: DocumentReference<CatalogItemDoc>
}

/** Doc at `config/greetings` (#872); absent = `DEFAULT_GREETING_SETTINGS`. */
export interface GreetingSettingsDoc extends GreetingSettings, AuditFields {}

/**
 * Doc at `config/greetingWeather` (#872), function-written. `measuredAt` is
 * null until a first fetch succeeded; times are epoch ms.
 */
export type GreetingWeatherDoc = Omit<WeatherMeasurement, "measuredAt"> & {
  measuredAt: number | null
  fetchedAt: number | null
  attemptedAt: number
}

/**
 * Doc at `greeting_rules/{id}` (#872). Written only through the catalogCall
 * method `saveGreetingRule`. A rule from a newer build may not fit this
 * type — check with `isKnownGreetingRule` before relying on it (ADM-24).
 */
export interface GreetingRuleDoc extends GreetingRule, AuditFields {}

/** Doc at `greeting_illustrations/{id}` (#872), written like the rules. */
export interface GreetingIllustrationDoc extends GreetingIllustration, AuditFields {}

/**
 * Doc at `config/paymentImport`, function-written: up to when bank
 * statements are imported. Only older bills can be paid online
 * (`billOnlinePayability`). Absent before the first import.
 */
export interface PaymentImportDoc {
  reconciledUntil?: Timestamp
}

/**
 * Doc at `config/flags`, function-written: the feature flags for everyone
 * (ADR-0058). Read through `useFeatureFlags`. Absent = all off.
 */
export interface FeatureFlagsDoc {
  values?: FeatureFlagValues
  modifiedAt?: Timestamp
}

export type ConfigDoc =
  | PricingConfigDoc
  | CatalogReferencesDoc
  | Record<string, unknown>

/**
 * Doc at `courses/{offerId}/links/{participantId}` (#842): an edoobox course
 * participant linked to an account; the doc id is edoobox's participant id.
 * Function-written; admins read (ADM-18).
 */
export interface CourseLinkDoc {
  offerId: string
  edooboxUserId: string
  user: DocumentReference<UserDoc>
  choice: "no" | "temp" | "yes"
  linkedBy: DocumentReference<UserDoc>
  linkedAt: Timestamp
  offerTitle: string
  participantName: string
}
