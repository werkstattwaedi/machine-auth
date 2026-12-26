import { DocumentReference, Timestamp } from "firebase-admin/firestore";
import type { FeatureFlagValues, PermissionGrants, UsageGroup } from "@oww/shared";

import type {
  DiscountLevel,
  ItemType,
  PricingModel,
  UsageType,
  VariantPrice,
  PaymentMethod,
} from "@oww/shared";
export {
  priceForTier,
  type DiscountLevel,
  type ItemType,
  type PricingModel,
  type UsageType,
  type VariantPrice,
  type PaymentMethod,
  type PaidVia,
} from "@oww/shared";

/**
 * Firestore entity type definitions
 * These represent the actual shape of documents in Firestore
 */

export interface BillingAddress {
  company: string;
  street: string;
  zip: string;
  city: string;
}

export interface UserEntity {
  created: Timestamp;
  firstName: string;
  lastName: string;
  // Login e-mail, normalized (trim + lowercase). Canonical: Firebase Auth
  // follows it (ADR-0043). null for legacy login-less family members
  // (ADR-0029; no longer created, ADR-0048).
  email?: string | null;
  // Contact number, E.164. The Auth-linked (SMS login) number must be null
  // or equal to this; a mismatch unlinks it (ADR-0043).
  phone?: string | null;
  // Grants keyed by permission id (#843); read through heldPermissionIds /
  // grantedPermissionIds (@oww/shared). The ref list is the shape from
  // before scripts/migrate-permission-grants.ts.
  permissions: PermissionGrants<DocumentReference, Timestamp> | DocumentReference[];
  roles: string[];
  termsAcceptedAt?: Timestamp | null;
  userType?: "erwachsen" | "kind" | "firma";
  // Denormalized pointer to the user's single active membership; maintained
  // by onMembershipWritten + the daily expiry job. `null` → not a member.
  activeMembership?: DocumentReference | null;
  billingAddress?: BillingAddress | null; // Required when userType == "firma"
  // The Workspace groups the account is in (ADR-0053): which of the
  // Freiwilligengruppe / Interne Nutzung usage types it may claim. Written
  // only by syncUsageGroups; absent = neither.
  usageGroups?: UsageGroup[];
  // Feature flags switched for this account alone (ADR-0058); read through
  // isFeatureEnabled (@oww/shared). Written only by setUserFeatureFlag.
  featureFlags?: FeatureFlagValues;
  // Id of the last membership the kiosk greeting celebrated (#872, KIO-38).
  // Written only by verifyTagCheckout; a renewal keeps the id, so it isn't
  // celebrated again.
  celebratedMembershipId?: string;
}

export interface TokenEntity {
  userId: DocumentReference; // Reference to /users/{userId}
  registered: Timestamp;
  deactivated?: Timestamp;
  label: string;
  // Last observed SDM read counter (24-bit). Updated atomically in
  // verifyTagCheckout to defend against URL replay. Absent on tokens that
  // predate the replay-defense rollout (treated as 0).
  lastSdmCounter?: number;
  // When this badge first reached the kiosk's greeting screen (#872, KIO-37).
  // Written only by verifyTagCheckout, with the counter. Absent = the next
  // greeting is the badge's first.
  firstGreetedAt?: Timestamp;
}

export interface PermissionEntity {
  name: string;
}

/**
 * Machine control mechanism (mirrors the `MachineControl` proto oneof).
 *
 * - `relay`: relay follows the session; billed on wall-clock session duration.
 * - `gateway_sensing`: relay stays on for the session but the terminal leases a
 *   sensing session from the gateway, which runs the device-specific protocol
 *   (e.g. the xTool laser's WebSocket) and reports running/idle. Only active
 *   ("running") time is billed (usage `activeSeconds`) and the session auto-ends
 *   after `idleTimeoutSec` ready-but-idle. `kind` picks the gateway backend.
 *   See ADR-0035; `shelly_power` (power-metered, gateway-switched) ADR-0054.
 */
export type MachineControl =
  | { type: "relay" }
  | (GatewaySensingCommon & {
      kind: "xtool_laser";
      host: string;
      port?: number;
    })
  | (GatewaySensingCommon & {
      // Shelly-powered machine (ADR-0054): `actuator` is switched through the
      // gateway instead of the relay; billable signals decide activeSeconds.
      kind: "shelly_power";
      actuator?: ShellyEndpoint;
      signals: PowerSignal[];
    });

interface GatewaySensingCommon {
  type: "gateway_sensing";
  pollIntervalSec?: number;
  idleTimeoutSec?: number;
  idleWarningSec?: number;
  /** Beep during the idle warning, every N s (ADR-0054). */
  idleWarningRepeatSec?: number;
  /** Stopp needs OK held N s and is refused while billable (ADR-0054). */
  endHoldSec?: number;
}

export interface ShellyEndpoint {
  host: string;
  component: string;
}

export interface PowerSignal extends ShellyEndpoint {
  role: "billable" | "activity";
  thresholdW: number;
  riseSec?: number;
  fallSec?: number;
}

export interface MachineEntity {
  name: string;
  workshop: string; // Workshop ID (e.g., "holz", "metall")
  checkoutTemplateId: DocumentReference; // Reference to /catalog/{itemId}
  requiredPermission: DocumentReference[]; // References to /permission/{permissionId}
  maco: DocumentReference; // Reference to /maco/{deviceId}
  control: MachineControl;
}

export interface MaCoEntity {
  name: string;
}

/**
 * Authentication entity for NTAG424 3-pass mutual auth.
 * Created during AuthenticateTag, completed during CompleteTagAuth.
 */
export interface AuthenticationEntity {
  tokenId: DocumentReference; // Reference to /tokens/{tokenId}
  keySlot: number; // Which key was used (0-4)
  created: Timestamp;

  // Crypto state - set to null once auth completes successfully
  inProgressAuth: {
    rndA: Uint8Array; // Cloud-generated random (RndA)
    rndB: Uint8Array; // Tag's random after decryption (RndB)
  } | null;

  // Firestore TTL marker. Set to created + 5 min on creation so abandoned
  // in-progress auth docs (firmware crash, lost power) get auto-deleted.
  // Cleared (set to null) on successful completion to retain the record.
  ttlAt?: Timestamp | null;
}

/**
 * Usage entity for machine usage tracking (audit trail).
 */
export interface UsageMachineEntity {
  userId: DocumentReference; // Reference to /users/{userId}
  authenticationId: DocumentReference | null; // Reference to /authentications/{authId}
  machine: DocumentReference; // Reference to /machine/{machineId}
  startTime: Timestamp;
  endTime: Timestamp;
  endReason?: string; // JSON of CheckOutReason
  checkoutItemRef?: DocumentReference; // Reference to /checkouts/{checkoutId}/items/{itemId} when billed
  // Only on old records: linked but never billed, because it reached the
  // checkout after a verified payment priced it. Since ADR-0056 such time
  // moves to the person's next visit instead.
  notBilledReason?: "after_verified_payment";
  workshop?: string | null; // Denormalized from machine
}

// --- Catalog ---

// PricingModel, DiscountLevel, VariantPrice, and priceForTier are re-exported
// from `@oww/shared` at the top of this file — they live there because the
// web app and (future) printer encoder need the same definitions, and the
// types have no firebase SDK coupling.

export interface CatalogVariant {
  id: string;                            // stable within the item, e.g. "default", "m2", "zuschnitt-a3", "single", "family"
  // Display label (e.g. "Per m²", "Zuschnitt A3"). Only meaningful when
  // an item has more than one variant; single-variant items rely on the
  // catalog `name` to describe themselves and leave `label` unset.
  label?: string | null;
  pricingModel: PricingModel;
  unitPrice: VariantPrice;
}

/**
 * Doc at `config/catalog-references`. Singleton lookup table for catalog
 * items referenced by production code. The seed writes this alongside
 * the catalog; ops can rebind a reference (e.g. roll a new membership
 * SKU mid-year) without a code deploy.
 */
export interface CatalogReferencesEntity {
  /** The Mitgliedschaft catalog item (variants: "single", "family"). */
  membership: DocumentReference;
  /** The NFC-Badge catalog item (variants: "standard", "gratis"). */
  badge?: DocumentReference;
}

export interface CatalogEntity {
  code: string;
  name: string;
  /** Curated pricelist label fields (`Etikett Name` / `Etikett Mass`);
   *  absent on items not sourced from the pricelist import. */
  labelName?: string;
  labelMass?: string;
  workshops: string[];
  /**
   * Root-to-leaf category path. Free-form values, not pre-registered;
   * queryable with `array-contains` at any depth. The picker derives the
   * chip tree from the values present among items in the current scope.
   */
  category: string[];
  active: boolean;
  userCanAdd: boolean;
  /**
   * What this item is, for billing-section bucketing (issue #105). Absent
   * means `material`. Machine catalog items (manual-hour entry / NFC usage)
   * carry `machine`.
   */
  type?: ItemType;
  description?: string | null;
  /**
   * 1..n purchase options. `variants[0]` is canonical: the picker uses it
   * silently when length == 1; auto-bill flows resolve through it. Array
   * order is meaningful — keep the default first.
   */
  variants: CatalogVariant[];
}

// --- Checkouts ---

// "cancelled" (ADR-0042): an admin voided this closed visit. The doc stays
// in place as the as-billed record; a corrected re-issue is a *new* closed
// checkout linked via `supersededByCheckoutRef` / `supersedesCheckoutRef`.
// Or its own person cancelled it while it was open and empty (#872): then it
// has no bill, no `closedAt` and no `statsFlushedAt`.
// Legacy docs lack the cancellation fields entirely — never filter on
// `== null`; the `status == "closed"` queries exclude cancelled docs.
//
// "awaiting_payment" (#812, ADR-0056): a payment for it was approved, at the
// Wallee terminal or online, and Wallee hasn't confirmed the money yet. Server-only. No bill, no
// `paymentMethod`, no `closedAt` — only Wallee's confirmation closes it —
// but it is no longer the person's open checkout: the `status == "open"`
// lookups skip it, so the next visit starts a new one.
export type CheckoutStatus = "open" | "awaiting_payment" | "closed" | "cancelled";

export interface CheckoutPersonEntity {
  name: string;
  email: string;
  userType: "erwachsen" | "kind" | "firma";
  billingAddress?: {
    company: string;
    street: string;
    zip: string;
    city: string;
  };
  // Which line this is, on every device sharing the open checkout (#872):
  // random, written by the checkout app. Missing on lines from the server or
  // an older app; not kept at close, and never relied on here.
  lineId?: string;

  // Only ever set on the checkout owner's own line (ADR-0048); older
  // checkouts may link a login-less family member (ADR-0029).
  userRef?: DocumentReference | null;

  // True when this person was already on another closed visit of the same
  // account opened on the same Zurich business day (boundary 03:00), so
  // their usage fee is waived for this one (issue #268, ADR-0050): the
  // owner matched by account, everyone else by name + person type. Never
  // set on a guest checkout. Derived authoritatively at close time from
  // the account's closed checkouts — there is no separate denormalized
  // "charged today" record. The invoice PDF reads this flag so the
  // per-person fee it re-derives stays consistent with the billed total.
  entryFeeWaivedToday?: boolean;

  // The person's own usage type (issue #605, ADR-0050): decides their usage
  // fee. Absent on checkouts closed before #605 — readers fall back to the
  // checkout's top-level `usageType` (`person.usageType ?? checkout.usageType`).
  usageType?: UsageType;

  // users/{owner}/savedPersons/{id} this line was added from (issue #605).
  // Kept only when that doc exists at close; a plain link — the same-day
  // waiver matches by name (ADR-0050).
  savedPersonId?: string;
}

export interface CheckoutSummaryEntity {
  /** Net amount actually billed (raw sections minus the usage discount). */
  totalPrice: number;
  /**
   * Raw (pre-discount) section amounts. The usage-type discount is applied
   * on top (see {@link discountAmount}); storing raw lets the invoice
   * re-render standard prices with a per-section "waived" note rather than
   * silently showing zero (issue #284). No legacy data to migrate.
   */
  entryFees: number;
  machineCost: number;
  materialCost: number;
  tip: number;
  /**
   * Total discount waived by the usage type:
   * `(entryFees + machineCost + materialCost + tip) - totalPrice`.
   * Zero for `regular`. Issue #284.
   */
  discountAmount?: number;
}

export interface CheckoutEntity {
  userId: DocumentReference; // Reference to /users/{userId}
  status: CheckoutStatus;
  // The visit's type (issue #605): derived from the persons at close
  // (`deriveVisitUsageType`); decides machine time and material.
  // `materialbezug` — nobody works in the workshop — marks a purchase-only
  // checkout (CHK-9, `isPurchaseOnly`).
  usageType: UsageType;
  created: Timestamp;
  workshopsVisited: string[];
  persons: CheckoutPersonEntity[];
  modifiedBy: string | null;
  modifiedAt: Timestamp;

  // Firebase Auth UID of the user who created this checkout. Set to
  // `request.auth.uid` for every client-side create (anonymous OR
  // signed-in Firebase Auth). Stable across the checkout's lifetime —
  // unlike `modifiedBy`, which tracks the last writer — so the
  // abandoned-checkout cleanup job can pair an expired anon auth user
  // with the checkouts they created. Null only for system / admin-SDK
  // writes. Issue #318.
  firebaseUid?: string | null;

  // Set when nobody was in the workshop: the automatic renewal invoice
  // (since #872; older ones lack it, see isRenewalInvoice). Function-only.
  source?: "membership-renewal";

  // Set when a bill is created for this checkout
  billRef?: DocumentReference | null;

  // Only present when status == "closed"
  closedAt?: Timestamp;
  notes?: string | null;
  summary?: CheckoutSummaryEntity;

  // Customer's last selected payment-method tab on Step 4 (Bezahlen).
  // Written fire-and-forget on every tab click. Distinct from the bill's
  // paymentMethodConfirmationTime/Source, which mark the commit-time ack
  // and gate the invoice email + membership activation.
  paymentMethod?: PaymentMethod | null;

  // Server-only: one Timestamp appended per stale-open-checkout reminder
  // sent (#531). The cron derives the next due reminder purely from this
  // array's length + last entry, so the cadence stays config-only. Denied
  // to client writes in firestore.rules (open-update denylist) so a user
  // can't self-mute their reminders.
  remindersSent?: Timestamp[];

  // --- Cancellation (ADR-0042, #872) / corrected re-issue. Server-only. ---
  cancelledAt?: Timestamp | null;
  cancelledBy?: string | null; // uid of the admin, or of the visit's own person
  cancellationReason?: string | null;
  supersededByCheckoutRef?: DocumentReference | null;
  supersedesCheckoutRef?: DocumentReference | null;
  // Explicit `null` on cancelled + replacement checkouts written by the
  // correction callable (never on a visit its person cancelled); the daily stats export flushes those rows (they
  // sit behind the `closedAt` watermark) and stamps the timestamp. Absent
  // on every other doc, so `where("statsFlushedAt", "==", null)` is a
  // precise "pending flush" query.
  statsFlushedAt?: Timestamp | null;

  // --- Payment terminal (ADR-0051). Server-only (open-update denylist). ---
  // Attempts `prepareTerminalPayment` priced while the checkout was open,
  // keyed by attempt number. Each one stays settleable until the checkout
  // closes — money may still arrive for an older attempt after a newer one
  // was prepared. Deleted at close.
  terminalAttempts?: Record<string, TerminalAttemptEntity>;
  // Last attempt number handed out; only ever grows.
  terminalAttemptCount?: number;
  // The kiosk's report that the terminal approved an attempt, which moved
  // the checkout to "awaiting_payment" (#812). Deleted at close.
  terminalApproval?: TerminalApprovalEntity;
  // --- Online payment on Wallee's page (ADR-0056). Server-only, admins
  // included. ---
  // Attempts `prepareWebPayment` priced, keyed by attempt number; settleable
  // until the checkout closes, like the terminal's. Deleted at close.
  webAttempts?: Record<string, WebAttemptEntity>;
  // Last online attempt number handed out; only ever grows.
  webAttemptCount?: number;
  // Wallee's approval of one of them, which moved the checkout to
  // "awaiting_payment" until the money is captured. Deleted at close.
  webApproval?: PaymentApprovalEntity;
  // The Wallee transaction whose payment closed this checkout.
  walleeTransactionId?: number | null;
}

/** An approved attempt whose money hasn't been confirmed. */
export interface PaymentApprovalEntity {
  attempt: number;
  /** When we learned of it. */
  reportedAt: Timestamp;
  /** Last `*_payment_unconfirmed` alert; re-alerted after a week. */
  alertedAt?: Timestamp | null;
}

/** The kiosk's word that the terminal approved an attempt (#812): not money. */
export interface TerminalApprovalEntity extends PaymentApprovalEntity {
  /** The principal that reported it (the attempt's `preparedBy`, normally). */
  reportedBy: string;
}

/**
 * One priced terminal attempt: the close it becomes once Wallee confirms
 * the payment. Settlement uses this stored input — what the person saw and
 * paid — not a re-pricing at confirmation time.
 */
export interface TerminalAttemptEntity {
  reference: string;
  /** CHF, the amount sent to the terminal. */
  amount: number;
  usageType: UsageType;
  persons: CheckoutPersonEntity[];
  summary: CheckoutSummaryEntity;
  /**
   * The checkout's items as priced, by item doc id. Settlement closes the
   * checkout with exactly these, whatever changed since (ADR-0051).
   */
  items: Record<string, CheckoutItemEntity>;
  /** Ids of the `usage_machine` records linked to each machine row when priced, by item id. */
  machineUsageIds: Record<string, string[]>;
  /** `stableKey` of the checkout's persons when priced, to notice a change. */
  checkoutPersonsKey: string;
  /** The principal that prepared it; stamped as `modifiedBy` on the close. */
  preparedBy: string;
  createdAt: Timestamp;
}

/**
 * One attempt to pay online, on a visit or an open bill (ADR-0056). We
 * created its Wallee transaction ourselves, and only that one settles it.
 */
export interface StoredWebAttempt {
  reference: string;
  /** CHF, the amount of the transaction. */
  amount: number;
  /**
   * Null between storing the attempt and Wallee's answer, and for good when
   * creating the transaction failed; nobody ever got a payment page then.
   */
  transactionId: number | null;
  createdAt: Timestamp;
  /** When the person was last sent back to this attempt's page, if ever. */
  openedAt?: Timestamp;
  /** The principal that prepared it. */
  preparedBy: string;
}

/** A visit's online attempt: priced like one at the terminal. */
export interface WebAttemptEntity extends TerminalAttemptEntity, StoredWebAttempt {}


export type ItemOrigin = "nfc" | "manual" | "qr";

export interface CheckoutItemEntity {
  workshop: string;
  description: string;
  origin: ItemOrigin;
  /**
   * Billing-section classification (issue #105). Absent means `material`.
   * Authoritative for machine-vs-material bucketing — see `isMachineItem`.
   */
  type?: ItemType;
  catalogId: DocumentReference | null; // Reference to /catalog/{itemId}, null for free-form
  /** Matches catalog.variants[i].id when catalogId is set; null for ad-hoc origin="manual" / "qr". */
  variantId?: string | null;
  created: Timestamp;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  formInputs?: { quantity: number; unit: string }[];
  pricingModel?: PricingModel | null;
  /**
   * Self-service badge purchase (server-written ONLY — firestore.rules deny
   * these fields on client writes): the tapped badge's token id, carried on
   * the line item until checkout close associates `tokens/{tokenId}` with
   * the checkout's user.
   */
  tokenId?: string;
  /**
   * The SDM read counter of the purchase tap, stamped into the new token
   * doc at association so a captured pre-registration tap URL can't be
   * replayed as a sign-in afterwards.
   */
  badgeSdmCounter?: number;
}

// --- Memberships ---

export type MembershipType = "single" | "family";
export type MembershipStatus = "active" | "expired" | "cancelled";

export interface MembershipEntity {
  type: MembershipType;
  status: MembershipStatus;
  lastPaidAt: Timestamp | null;
  validUntil: Timestamp;
  ownerUserId: DocumentReference; // Reference to /users/{userId}
  members: DocumentReference[]; // References to /users/{userId}[]
  paymentCheckouts: DocumentReference[]; // References to /checkouts/{id}[]
  // Annual auto-renewal flag (issue #323). Missing value is treated as
  // true so legacy docs keep renewing until explicitly cancelled.
  autoRenew?: boolean;
  // Open renewal bill while a renewal invoice is outstanding; non-null
  // makes the daily renewalInvoicer cron skip this membership. Cleared
  // to null once the renewal is paid (applyMembershipPayment).
  pendingRenewalBill?: DocumentReference | null;
  notes?: string | null;
  created?: Timestamp;
  createdBy?: string | null;
  modifiedBy?: string | null;
  modifiedAt?: Timestamp;
}

export type MembershipInviteStatus =
  | "pending"
  | "accepted"
  | "rejected"
  | "revoked";

export interface MembershipInviteEntity {
  email: string; // normalized lowercase
  status: MembershipInviteStatus;
  invitedAt: Timestamp;
  invitedBy: DocumentReference; // Reference to /users/{userId}
  resolvedAt: Timestamp | null;
  resolvedUserId?: DocumentReference | null;
  ttlAt: Timestamp;
}

/**
 * users/{uid}/savedPersons/{id} (issue #605): a companion the account holder
 * saved on a check-in to pick again next time. Name and user type only —
 * never the usage type. Create and delete only; deleted with the owner.
 */
export interface SavedPersonEntity {
  firstName: string;
  lastName: string;
  userType: "erwachsen" | "kind";
  createdAt: Timestamp;
  modifiedBy: string | null;
  modifiedAt: Timestamp;
}
