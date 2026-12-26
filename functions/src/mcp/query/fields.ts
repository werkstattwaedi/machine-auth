// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What Claude may see (ADR-0055). This file is the gate between Firestore
 * and a chat transcript. Collections and fields have the names they have in
 * Firestore, and each field is one of three things:
 *
 * - **plain**: `text`, `date`, `ref` and so on. Shown as it is; ids are
 *   encrypted.
 * - **hidden**: `hidden(…)`. Encrypted; our own pages show the value.
 * - **left out**: in `omitted`. It never leaves the server in any form.
 *
 * A field that is nowhere in here is left out as well, and a test compares
 * the lists with firestore/schema.jsonc, so that a new one gets a decision.
 * What we compute is under `_synthetic`, never beside the stored fields.
 *
 * Before making a field plain, ask whether its value could ever name a
 * person or be written freely about one. Text people type (notes, reasons,
 * messages) is hidden, and so are the line descriptions of a visit, which a
 * visitor can type. Catalog text is ours and fine to show.
 *
 * Never add authentications, login codes, the `mcp*` collections, audit_log
 * or operations_log: they hold credentials or copies of whole documents. The
 * id of a token is the badge's own number: like every id it only leaves
 * encrypted, and our pages don't show it.
 */

import { Timestamp } from "firebase-admin/firestore";
import {
  BILL_DOCUMENT_INFO,
  OVERDUE_AFTER_DAYS,
  PAYMENT_METHODS,
  PAYMENT_METHOD_INFO,
  USAGE_TYPE_LABELS,
  USER_TYPE_LABELS,
  WORKSHOP_LABELS,
  billDocumentOf,
  billStatus,
  isGrantActive,
  type BillDocumentType,
  type BillStatusFields,
  type PermissionGrant,
  GREETING_LAYOUTS,
  GREETING_SITUATION_LABELS,
  GREETING_WEATHER_LABELS,
} from "@oww/shared";
import { formatBillReference, type BillReferenceFields } from "../../invoice/types";
import { formatFullName } from "../../util/username-utils";
import { formatWorkshopDateTime } from "../../util/workshop_timezone";
import type { Capability } from "../capabilities";

export type FieldData = Record<string, unknown>;

/** A key such as `constructor` must not find something on the prototype. */
export function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** The Firestore path, without ids. */
export type CollectionName =
  | "bills"
  | "checkouts"
  | "checkouts/items"
  | "users"
  | "tokens"
  | "memberships"
  | "usage_machine"
  | "machine"
  | "machine_reports"
  | "permission"
  | "catalog"
  | "price_lists"
  | "greeting_rules"
  | "greeting_illustrations";

export type ScalarType = "text" | "number" | "flag" | "date";

interface Common {
  /** German column title on our pages. */
  label: string;
  /** Not in a result unless asked for. */
  extra?: true;
  /** CHF, shown with two decimals on our pages. */
  money?: true;
}

/** A condition a derived field adds so Firestore reads less. */
export type NarrowClause = { path: string } & (
  { op: "==" | "<"; value: unknown } | { op: "in or null"; value: readonly string[] }
);

/** Not stored; computed the way the apps do. */
export type DerivedRule = Common & {
  kind: "derived";
  type: ScalarType;
  values?: Readonly<Record<string, string>>;
  compute(data: FieldData, nowMs: number): unknown;
  narrow?(wanted: readonly unknown[], nowMs: number): NarrowClause[];
};

export type FieldRules = Readonly<Record<string, FieldRule>>;

export type FieldRule =
  | DerivedRule
  | (Common &
      (
        | {
            kind: "value";
            type: ScalarType;
            list?: true;
            /** Set = only these are shown, on our pages under their label. */
            values?: Readonly<Record<string, string>>;
          }
        /** Encrypted, whatever it is. */
        | { kind: "hidden" }
        /** A DocumentReference. */
        | { kind: "ref"; to: CollectionName; list?: true }
        /** The plain-string id of a record. */
        | { kind: "id"; to: CollectionName; list?: true }
        | {
            kind: "map";
            fields: FieldRules;
            list?: true;
            /** One entry in words, where a change of it is shown. Null: field by field. */
            show?(entry: FieldData): string | null;
          }
        /** A map whose keys are record ids. */
        | { kind: "idMap"; to: CollectionName; fields: FieldRules }
        /** What we compute from the map it is in; only as `_synthetic`. */
        | { kind: "synthetic"; fields: Readonly<Record<string, DerivedRule>> }
      ));

export interface CollectionSpec {
  capability: Capability;
  /** For Claude. */
  description: string;
  /** For our pages. */
  label: string;
  fields: FieldRules;
  /** Stored fields that nobody has needed so far, or that nobody should get. */
  omitted: readonly string[];
  /** What our pages show for a record of this collection. */
  title(data: FieldData): string;
  /** Most documents one query reads. */
  readLimit: number;
}

const DEFAULT_READ_LIMIT = 500;

type Options = {
  extra?: true;
  list?: true;
  values?: Readonly<Record<string, string>>;
};
const value =
  (type: ScalarType) =>
  (label: string, options: Options = {}): FieldRule => ({
    kind: "value",
    type,
    label,
    ...options,
  });
const text = value("text");
const number = value("number");
const money = (label: string, options: Options = {}): FieldRule => ({
  ...number(label, options),
  money: true,
});
const flag = value("flag");
const date = value("date");
const ref = (
  to: CollectionName,
  label: string,
  options: { extra?: true; list?: true } = {}
): FieldRule => ({ kind: "ref", to, label, ...options });

/** Costs a lot of text, so as a field of its own it only comes when asked for. */
const hidden = (label: string): FieldRule => ({
  kind: "hidden",
  label,
  extra: true,
});
/** Stored as the plain uid. */
const uid = (label: string): FieldRule => ({
  kind: "id",
  to: "users",
  label,
  extra: true,
});
const synthetic = (fields: Readonly<Record<string, DerivedRule>>) =>
  ({ _synthetic: { kind: "synthetic", label: "Berechnet", fields } }) as const;

const EXTRA = { extra: true } as const;
const LIST = { list: true } as const;

const PAYMENT_METHOD_LABELS = Object.fromEntries(
  Object.entries(PAYMENT_METHOD_INFO).map(([id, info]) => [id, info.label])
);
const DOCUMENT_LABELS = Object.fromEntries(
  Object.entries(BILL_DOCUMENT_INFO).map(([id, info]) => [id, info.label])
);

const BILLING_ADDRESS: FieldRule = {
  kind: "map",
  label: "Rechnungsadresse",
  extra: true,
  fields: {
    company: hidden("Firma"),
    street: hidden("Strasse"),
    zip: hidden("PLZ"),
    city: hidden("Ort"),
  },
};

export const BILL_STATUS_LABELS = {
  paid: "bezahlt",
  open: "offen",
  overdue: "überfällig",
  beleg: "für die Sammelrechnung",
  cancelled: "storniert",
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

const PAYABLE_METHODS = PAYMENT_METHODS.filter((m) => !PAYMENT_METHOD_INFO[m].isAggregated);

function narrowByStatus(wanted: readonly unknown[], nowMs: number): NarrowClause[] {
  if (!wanted.every((s) => s === "open" || s === "overdue")) return [];
  const unpaid: NarrowClause[] = [
    { path: "paidAt", op: "==", value: null },
    // A Beleg on a Sammelrechnung never gets a `paidAt`: without this, years
    // of them would use up the reads. Every bill has the field since the
    // ADR-0052 backfill; null is a bill nobody committed.
    { path: "paymentMethod", op: "in or null", value: PAYABLE_METHODS },
  ];
  if (wanted.includes("open")) return unpaid;
  // The rule itself decides; this only skips bills that are too young for it.
  const dueBefore = Timestamp.fromMillis(nowMs - OVERDUE_AFTER_DAYS * DAY_MS);
  return [...unpaid, { path: "created", op: "<", value: dueBefore }];
}

/** `RE-4200001-1` → the stored number (base × 10 + digit, ADR-0042). */
function narrowByNumber(wanted: readonly unknown[]): NarrowClause[] {
  const match = wanted.length === 1 && /^(?:RE|BL)-(\d{1,12})(?:-(\d))?$/.exec(String(wanted[0]));
  if (!match) return [];
  return [
    {
      path: "referenceNumber",
      op: "==",
      value: Number(match[1]) * 10 + Number(match[2] ?? 0),
    },
  ];
}

const onDay = (prefix: string, field: string) => (data: FieldData) => {
  const at = data[field];
  return at instanceof Timestamp
    ? `${prefix} ${formatWorkshopDateTime(at.toDate(), "dd.MM.yyyy")}`
    : prefix;
};
const named =
  (fallback: string, field = "name") =>
  (data: FieldData) =>
    typeof data[field] === "string" && data[field] !== "" ? (data[field] as string) : fallback;

const PRICE_UNITS: Readonly<Record<string, string>> = {
  area: " / m²",
  length: " / m",
  weight: " / kg",
  count: " / Stk",
  time: " / Std.",
  sla: " / l",
};

/** "A3: 5.65 / Stk (Mitglieder 4.50)" */
function shownVariant({ label, pricingModel, unitPrice }: FieldData): string | null {
  const price = (unitPrice ?? {}) as { default?: unknown; member?: unknown };
  if (typeof price.default !== "number") return null;
  const member = typeof price.member === "number" ? ` (Mitglieder ${price.member.toFixed(2)})` : "";
  const name = typeof label === "string" && label ? `${label}: ` : "";
  return `${name}${price.default.toFixed(2)}${PRICE_UNITS[String(pricingModel)] ?? ""}${member}`;
}

/** How somebody last tried to pay an open visit. */
function lastAttempt(data: FieldData): { via: string; at: Timestamp } | null {
  const of = (via: string, attempts: unknown) =>
    Object.values((attempts ?? {}) as Record<string, { createdAt?: unknown }>).flatMap(
      ({ createdAt: at }) => (at instanceof Timestamp ? [{ via, at }] : [])
    );
  const all = [...of("terminal", data.terminalAttempts), ...of("online", data.webAttempts)];
  return all.sort((a, b) => b.at.toMillis() - a.at.toMillis())[0] ?? null;
}

const reference = (data: FieldData) =>
  typeof data.referenceNumber === "number"
    ? formatBillReference(data as unknown as BillReferenceFields)
    : null;

export const COLLECTIONS: Readonly<Record<CollectionName, CollectionSpec>> = {
  bills: {
    capability: "bills.read",
    description:
      "Bills in CHF. _synthetic.status is beleg for one that is collected on a monthly bill and " +
      "never payable itself: leave those out of sums of what is owed.",
    label: "Rechnungen",
    fields: {
      ...synthetic({
        number: {
          kind: "derived",
          type: "text",
          label: "Nummer",
          compute: reference,
          narrow: narrowByNumber,
        },
        status: {
          kind: "derived",
          type: "text",
          label: "Status",
          values: BILL_STATUS_LABELS,
          compute: (data, nowMs) => billStatus(data as BillStatusFields, nowMs),
          narrow: narrowByStatus,
        },
        days_since_issue: {
          kind: "derived",
          type: "number",
          label: "Tage seit Rechnung",
          extra: true,
          compute: ({ created }, nowMs) =>
            created instanceof Timestamp
              ? Math.floor((nowMs - created.toMillis()) / DAY_MS)
              : undefined,
        },
        document: {
          kind: "derived",
          type: "text",
          label: "Dokument",
          extra: true,
          values: DOCUMENT_LABELS,
          compute: (data) => billDocumentOf(data) as BillDocumentType,
        },
      }),
      amount: money("Betrag"),
      created: date("Datum"),
      paidAt: date("Bezahlt am"),
      userId: ref("users", "Person"),
      paymentMethod: text("Zahlungsart", {
        ...EXTRA,
        values: PAYMENT_METHOD_LABELS,
      }),
      paidVia: text("Bezahlt über", {
        ...EXTRA,
        values: {
          raisenow: "RaiseNow",
          ebanking: "E-Banking",
          free: "nichts zu zahlen",
          wallee_terminal: "Karte / TWINT",
          wallee_web: "Online",
        },
      }),
      source: text("Herkunft", {
        ...EXTRA,
        values: {
          checkout: "Besuch",
          "membership-renewal": "Verlängerung Mitgliedschaft",
        },
      }),
      checkouts: ref("checkouts", "Besuche", { ...EXTRA, ...LIST }),
      aggregatedIntoBillRef: ref("bills", "Sammelrechnung", EXTRA),
      supersededByBillRef: ref("bills", "Ersetzt durch", EXTRA),
      supersedesBillRef: ref("bills", "Ersetzt", EXTRA),
      cancelledAt: date("Storniert am", EXTRA),
      cancelledBy: uid("Storniert von"),
      cancellationReason: hidden("Stornogrund"),
      correctionReason: hidden("Korrekturgrund"),
      emailSentAt: date("Mail gesendet am", EXTRA),
      emailSkippedReason: text("Keine Mail, weil", {
        ...EXTRA,
        values: { "no-recipient": "keine Adresse" },
      }),
      mailRequestedAt: date("Mail nochmals verlangt am", EXTRA),
      walleeReceiptText: hidden("Zahlungsbeleg"),
    },
    omitted: [
      // As `_synthetic`: stored differently, or differently for older bills.
      "referenceNumber",
      "document",
      "kind",
      "currency",
      "storagePath",
      "pdfGeneratedAt",
      "paymentMethodConfirmationTime",
      "paymentMethodConfirmationSource",
      "walleeTransactionId",
      "walleePaymentBrand",
      "webAttempts",
      "webAttemptCount",
      "correctedBillRefs",
      "cancellationNoticeSentAt",
      "modifiedBy",
      "modifiedAt",
    ],
    title: (data) => reference(data) ?? "Rechnung",
    readLimit: DEFAULT_READ_LIMIT,
  },

  checkouts: {
    capability: "visits.read",
    description:
      "Workshop visits and purchases. userId is empty for a visitor without an account; " +
      "persons lists everyone on the visit.",
    label: "Besuche",
    fields: {
      ...synthetic({
        // Only while it is open: closing it drops the attempts.
        payment_tried_at: {
          kind: "derived",
          type: "date",
          label: "Zahlung zuletzt versucht",
          extra: true,
          compute: (data) => lastAttempt(data)?.at,
        },
        payment_tried_with: {
          kind: "derived",
          type: "text",
          label: "Zahlung versucht über",
          extra: true,
          values: { terminal: "Zahlterminal", online: "Online" },
          compute: (data) => lastAttempt(data)?.via,
        },
      }),
      status: text("Status", {
        values: {
          open: "offen",
          awaiting_payment: "Zahlung ausstehend",
          closed: "abgeschlossen",
          cancelled: "storniert",
        },
      }),
      created: date("Beginn"),
      closedAt: date("Abschluss"),
      userId: ref("users", "Person"),
      usageType: text("Nutzung", { values: USAGE_TYPE_LABELS }),
      workshopsVisited: text("Werkstätten", {
        ...LIST,
        values: WORKSHOP_LABELS,
      }),
      summary: {
        kind: "map",
        label: "Beträge",
        fields: {
          totalPrice: money("Total"),
          entryFees: money("Nutzungsgebühren"),
          machineCost: money("Maschinen"),
          materialCost: money("Material"),
          tip: money("Trinkgeld"),
        },
      },
      paymentMethod: text("Zahlungsart", {
        ...EXTRA,
        values: PAYMENT_METHOD_LABELS,
      }),
      billRef: ref("bills", "Rechnung", EXTRA),
      persons: {
        kind: "map",
        list: true,
        extra: true,
        label: "Personen",
        fields: {
          name: hidden("Name"),
          email: hidden("E-Mail"),
          billingAddress: BILLING_ADDRESS,
          userType: text("Tarif", { values: USER_TYPE_LABELS }),
          usageType: text("Nutzung", { values: USAGE_TYPE_LABELS }),
          entryFeeWaivedToday: flag("Gebühr heute schon bezahlt"),
          userRef: ref("users", "Konto"),
        },
      },
      source: text("Herkunft", {
        ...EXTRA,
        values: { "membership-renewal": "Verlängerung Mitgliedschaft" },
      }),
      cancelledAt: date("Storniert am", EXTRA),
      cancelledBy: uid("Storniert von"),
      cancellationReason: hidden("Stornogrund"),
      notes: hidden("Notiz"),
      supersededByCheckoutRef: ref("checkouts", "Ersetzt durch", EXTRA),
      supersedesCheckoutRef: ref("checkouts", "Ersetzt", EXTRA),
    },
    omitted: [
      "persons.lineId",
      "persons.savedPersonId",
      "modifiedBy",
      "modifiedAt",
      "firebaseUid",
      "remindersSent",
      "statsFlushedAt",
      "terminalAttempts",
      "terminalAttemptCount",
      "terminalApproval",
      "webApproval",
      "webAttempts",
      "webAttemptCount",
      "walleeTransactionId",
    ],
    title: onDay("Besuch vom", "created"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  "checkouts/items": {
    capability: "visits.read",
    description: "The lines of one checkout; needs the id of that checkout in `parent`.",
    label: "Positionen",
    fields: {
      description: hidden("Bezeichnung"),
      catalogId: ref("catalog", "Artikel"),
      workshop: text("Werkstatt", { values: WORKSHOP_LABELS }),
      quantity: number("Menge"),
      unitPrice: money("Einzelpreis"),
      totalPrice: money("Betrag"),
      pricingModel: text("Preismodell", {
        values: {
          time: "Zeit",
          area: "Fläche",
          length: "Länge",
          count: "Stück",
          weight: "Gewicht",
          direct: "Betrag",
          sla: "Resin",
        },
      }),
      created: date("Erfasst am", EXTRA),
      origin: text("Erfasst über", {
        ...EXTRA,
        values: { nfc: "Badge", manual: "von Hand", qr: "QR-Code" },
      }),
      formInputs: {
        kind: "map",
        list: true,
        extra: true,
        label: "Eingetippt",
        fields: {
          quantity: number("Menge"),
          // Visitors' browsers write it: anything else could be any text.
          unit: text("Einheit", {
            values: {
              cm: "cm",
              g: "g",
              min: "Min.",
              h: "Std.",
              "Stk.": "Stk.",
              Stk: "Stk.",
              ml: "ml",
              layers: "Layer",
            },
          }),
        },
      },
    },
    // A visitor's browser writes the variant, too.
    omitted: ["variantId", "tokenId", "badgeSdmCounter"],
    title: named("Position", "description"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  users: {
    capability: "people.read",
    description:
      "Accounts. A permission only counts while its _synthetic.active is true: one from a course " +
      "holds during its windows.",
    label: "Personen",
    fields: {
      firstName: hidden("Vorname"),
      lastName: hidden("Nachname"),
      email: hidden("E-Mail"),
      phone: hidden("Telefon"),
      billingAddress: BILLING_ADDRESS,
      created: date("Konto seit"),
      userType: text("Tarif", { values: USER_TYPE_LABELS }),
      roles: text("Rollen", {
        ...LIST,
        values: { admin: "Admin", vereinsmitglied: "Vereinsmitglied" },
      }),
      activeMembership: ref("memberships", "Mitgliedschaft"),
      usageGroups: text("Gruppen", {
        ...LIST,
        ...EXTRA,
        values: {
          volunteering: USAGE_TYPE_LABELS.volunteering,
          intern: USAGE_TYPE_LABELS.intern,
        },
      }),
      permissions: {
        kind: "idMap",
        to: "permission",
        label: "Berechtigungen",
        extra: true,
        fields: {
          permission: ref("permission", "Berechtigung"),
          ...synthetic({
            active: {
              kind: "derived",
              type: "flag",
              label: "Gilt jetzt",
              compute: (grant, nowMs) => isGrantActive(grant as unknown as PermissionGrant, nowMs),
            },
          }),
          windows: {
            kind: "map",
            list: true,
            label: "Gilt nur",
            fields: { from: date("von"), until: date("bis") },
          },
          source: text("Herkunft", {
            values: { admin: "Admin", course: "Kurs", legacy: "von früher" },
          }),
          grantedAt: date("Erteilt am"),
          grantedBy: ref("users", "Erteilt von"),
        },
      },
      termsAcceptedAt: date("Nutzungsbedingungen akzeptiert am", EXTRA),
    },
    omitted: [
      "permissions.course",
      "edooboxLeaderId",
      "accountInstructionsSentAt",
      "celebratedMembershipId",
      "featureFlags",
      "savedPersons",
    ],
    title: (data) =>
      formatFullName(data as { firstName?: string; lastName?: string }) ||
      named("Ohne Namen", "email")(data),
    readLimit: DEFAULT_READ_LIMIT,
  },

  tokens: {
    capability: "people.read",
    description:
      "Badges. deactivated is when one was blocked; empty = it works. Change them with " +
      "propose_changes.",
    label: "Badges",
    fields: {
      userId: ref("users", "Person"),
      registered: date("Registriert am"),
      deactivated: date("Gesperrt seit"),
      label: hidden("Bezeichnung"),
    },
    omitted: ["firstGreetedAt", "lastSdmCounter"],
    title: onDay("Badge vom", "registered"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  memberships: {
    capability: "people.read",
    description:
      "Memberships of the association. members includes the owner. Change them with propose_changes.",
    label: "Mitgliedschaften",
    fields: {
      type: text("Art", { values: { single: "Einzel", family: "Familie" } }),
      status: text("Status", {
        values: {
          active: "aktiv",
          expired: "abgelaufen",
          cancelled: "gekündigt",
        },
      }),
      validUntil: date("Gültig bis"),
      ownerUserId: ref("users", "Inhaber*in"),
      members: ref("users", "Mitglieder", LIST),
      autoRenew: flag("Verlängert sich"),
      lastPaidAt: date("Zuletzt verrechnet", EXTRA),
      created: date("Beginn", EXTRA),
      paymentCheckouts: ref("checkouts", "Zahlungen", { ...EXTRA, ...LIST }),
      pendingRenewalBill: ref("bills", "Offene Verlängerung", EXTRA),
      notes: hidden("Notiz"),
    },
    omitted: ["modifiedBy", "modifiedAt", "createdBy", "invites"],
    title: onDay("Mitgliedschaft bis", "validUntil"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  usage_machine: {
    capability: "usage.read",
    description: "Machine sessions. billableSeconds is what was charged.",
    label: "Maschinenzeiten",
    fields: {
      userId: ref("users", "Person"),
      machine: ref("machine", "Maschine"),
      workshop: text("Werkstatt", { values: WORKSHOP_LABELS }),
      startTime: date("Beginn"),
      endTime: date("Ende"),
      billableSeconds: number("Verrechnete Sekunden"),
      activeSeconds: number("Aktive Sekunden", EXTRA),
      checkoutItemRef: ref("checkouts/items", "Position", EXTRA),
      notBilledReason: text("Nicht verrechnet", {
        ...EXTRA,
        values: { after_verified_payment: "nach der Zahlung eingetroffen" },
      }),
    },
    omitted: ["authenticationId", "endReason"],
    title: onDay("Maschinenzeit vom", "startTime"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  machine: {
    capability: "machines.read",
    description: "Machines. blocked is set while an admin has taken one out of service.",
    label: "Maschinen",
    fields: {
      name: text("Name"),
      workshop: text("Werkstatt", { values: WORKSHOP_LABELS }),
      requiredPermission: ref("permission", "Nötige Berechtigungen", LIST),
      checkoutTemplateId: ref("catalog", "Artikel"),
      blocked: {
        kind: "map",
        label: "Gesperrt",
        fields: {
          kind: text("Grund", {
            values: { problem: "Problem", maintenance: "Wartung" },
          }),
          at: date("Seit"),
          note: hidden("Notiz"),
          byName: hidden("Gesperrt von"),
        },
      },
    },
    omitted: ["maco", "control"],
    title: named("Maschine"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  machine_reports: {
    capability: "machines.read",
    description: "Problems people reported about a machine. The message itself is hidden.",
    label: "Meldungen",
    fields: {
      machine: ref("machine", "Maschine"),
      status: text("Status", { values: { open: "offen", done: "erledigt" } }),
      created: date("Gemeldet am"),
      resolvedAt: date("Erledigt am"),
      userId: ref("users", "Person"),
      message: hidden("Meldung"),
      reporterName: hidden("Gemeldet von"),
    },
    omitted: [],
    title: onDay("Meldung vom", "created"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  permission: {
    capability: "machines.read",
    description: "What a person can be allowed to do, such as using the laser cutter.",
    label: "Berechtigungen",
    fields: { name: text("Name"), description: text("Beschreibung") },
    omitted: [],
    title: named("Berechtigung"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  catalog: {
    capability: "catalog.read",
    description:
      "What can be bought: material, machine time, memberships. Prices are in CHF per variant. " +
      "Change it with propose_changes.",
    label: "Katalog",
    fields: {
      code: text("Code"),
      name: text("Name"),
      workshops: text("Werkstätten", LIST),
      category: text("Kategorie", LIST),
      active: flag("Aktiv"),
      type: text("Art", {
        ...EXTRA,
        values: { material: "Material", machine: "Maschinenzeit", service: "Dienstleistung" },
      }),
      variants: {
        kind: "map",
        list: true,
        label: "Preise",
        show: shownVariant,
        fields: {
          id: text("Variante"),
          label: text("Bezeichnung"),
          pricingModel: text("Preismodell"),
          unitPrice: {
            kind: "map",
            label: "Preis",
            fields: { default: money("normal"), member: money("Mitglied") },
          },
        },
      },
      description: text("Beschreibung", EXTRA),
      userCanAdd: flag("Selbst erfassbar", EXTRA),
      labelName: text("Etikett Name", EXTRA),
      labelMass: text("Etikett Mass", EXTRA),
      modifiedAt: date("Geändert am", EXTRA),
    },
    omitted: ["modifiedBy"],
    title: ({ code, name }) => [code, name].filter(Boolean).join(" ") || "Artikel",
    // Small and public; a search has to look at all of it.
    readLimit: 2000,
  },

  price_lists: {
    capability: "catalog.read",
    description: "Printed price lists and the catalog items on each.",
    label: "Preislisten",
    fields: {
      name: text("Name"),
      active: flag("Aktiv"),
      footer: text("Fusszeile", EXTRA),
      generatedAt: date("Gedruckt am"),
      items: {
        kind: "id",
        to: "catalog",
        list: true,
        extra: true,
        label: "Artikel",
      },
    },
    omitted: ["modifiedBy", "modifiedAt"],
    title: named("Preisliste"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  greeting_rules: {
    capability: "greetings.read",
    description:
      "Greetings of the badge kiosk: `when` they show, and their texts. Of the matching ones the " +
      "lowest rank wins. Change them with propose_changes.",
    label: "Grüsse",
    fields: {
      name: text("Name"),
      active: flag("Aktiv"),
      rank: number("Vorrang"),
      weight: number("Häufigkeit"),
      layout: text("Layout", {
        values: Object.fromEntries(
          Object.entries(GREETING_LAYOUTS).map(([id, layout]) => [id, layout.label])
        ),
      }),
      when: {
        kind: "map",
        label: "Wann",
        fields: {
          situation: text("Anlass", { values: GREETING_SITUATION_LABELS }),
          dayNumber: number("Besuchstag", LIST),
          date: {
            kind: "map",
            label: "Datum",
            fields: {
              kind: text("Art", {
                values: { day: "Tag", range: "Zeitraum", nthWeekday: "Wochentag im Monat" },
              }),
              day: text("Tag"),
              from: text("von"),
              to: text("bis"),
              nth: number("wievielter"),
              weekday: number("Wochentag"),
              month: number("Monat"),
            },
          },
          weekday: number("Wochentag (1 = Montag)", LIST),
          hour: {
            kind: "map",
            label: "Uhrzeit",
            fields: { from: number("von"), to: number("bis") },
          },
          weather: text("Wetter", { values: GREETING_WEATHER_LABELS }),
          topWorkshop: text("Werkstatt", { values: WORKSHOP_LABELS }),
        },
      },
      texts: {
        kind: "map",
        list: true,
        label: "Texte",
        fields: {
          title: text("Titel"),
          line: text("Zeile"),
          tiles: {
            kind: "map",
            list: true,
            label: "Felder",
            fields: { heading: text("Titel"), text: text("Text") },
          },
        },
      },
      illustration: { kind: "id", to: "greeting_illustrations", label: "Bild" },
      modifiedAt: date("Geändert am", EXTRA),
    },
    omitted: ["modifiedBy"],
    title: named("Gruss"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  greeting_illustrations: {
    capability: "greetings.read",
    description:
      "Pictures of the greetings. svg is up to 100 KB long, so ask for it for one picture only.",
    label: "Bilder der Grüsse",
    fields: {
      name: text("Name"),
      tint: text("Wandfarbe"),
      svg: text("Zeichnung", EXTRA),
      modifiedAt: date("Geändert am", EXTRA),
    },
    omitted: ["modifiedBy"],
    title: named("Bild"),
    readLimit: DEFAULT_READ_LIMIT,
  },
};

export const COLLECTION_NAMES = Object.keys(COLLECTIONS) as CollectionName[];

/**
 * The collection a document belongs to, or null if it cannot be queried.
 * By the whole path: `items` also names other subcollections some day.
 */
export function collectionOf(path: string): CollectionName | null {
  const parts = path.split("/");
  if (parts.length % 2 !== 0) return null;
  const name = parts.filter((_, i) => i % 2 === 0).join("/");
  return hasOwn(COLLECTIONS, name) ? (name as CollectionName) : null;
}

/**
 * The rule for a dotted path. "list" = the path leads into the entries of a
 * list, which have no single value.
 */
export function ruleAt(spec: CollectionSpec, path: string): FieldRule | "list" | undefined {
  let fields: FieldRules | undefined = spec.fields;
  let rule: FieldRule | undefined;
  for (const segment of path.split(".")) {
    if (rule) {
      if (rule.kind === "idMap" || (rule.kind === "map" && rule.list)) return "list";
      fields = rule.kind === "map" || rule.kind === "synthetic" ? rule.fields : undefined;
    }
    rule = fields && hasOwn(fields, segment) ? fields[segment] : undefined;
    if (!rule) return undefined;
  }
  return rule;
}
