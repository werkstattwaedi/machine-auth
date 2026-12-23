// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What Claude may see (ADR-0055). This file is the gate between Firestore
 * and a chat transcript: a collection that is not here cannot be queried,
 * and a field that is not here comes out as a handle.
 *
 * Before adding a field, ask whether its value could ever name a person or
 * be written freely about one. Text people type (notes, reasons, messages)
 * stays out, and so do the line descriptions of a visit, which a visitor can
 * type. Catalog text is ours and fine to show.
 *
 * Never add tokens, authentications, login codes, the `mcp*` collections,
 * audit_log or operations_log: they hold credentials or copies of whole
 * documents.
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

/** What a handle stands for; also its prefix in the chat. */
export type RecordHandleType =
  | "person"
  | "bill"
  | "visit"
  | "visititem"
  | "machinetime"
  | "membership"
  | "machine"
  | "report"
  | "article"
  | "pricelist"
  | "permission";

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
  | { op: "==" | "<"; value: unknown }
  | { op: "in or null"; value: readonly string[] }
);

export type FieldRule = Common &
  (
    | {
        kind: "value";
        type: ScalarType;
        list?: true;
        /** Set = only these are shown, on our pages under their label. */
        values?: Readonly<Record<string, string>>;
      }
    /** A DocumentReference. */
    | { kind: "ref"; to: RecordHandleType; list?: true }
    /** The plain-string id of a record. */
    | { kind: "id"; to: RecordHandleType; list?: true }
    | { kind: "map"; fields: Readonly<Record<string, FieldRule>>; list?: true }
    /** A map whose keys are record ids; a derived field gets the entry. */
    | { kind: "idMap"; to: RecordHandleType; fields: Readonly<Record<string, FieldRule>> }
    /** Not stored; computed the way the apps do. */
    | {
        kind: "derived";
        type: ScalarType;
        values?: Readonly<Record<string, string>>;
        compute(data: FieldData, nowMs: number): unknown;
        narrow?(wanted: readonly unknown[], nowMs: number): NarrowClause[];
      }
  );

export type CollectionName =
  | "bills"
  | "visits"
  | "visit_items"
  | "people"
  | "memberships"
  | "machine_time"
  | "machines"
  | "machine_reports"
  | "permissions"
  | "catalog"
  | "price_lists";

export interface CollectionSpec {
  /** Firestore collection; for visit items the subcollection. */
  collection: string;
  handle: RecordHandleType;
  capability: Capability;
  /** For Claude. */
  description: string;
  /** For our pages. */
  label: string;
  fields: Readonly<Record<string, FieldRule>>;
  /** Known hidden fields, listed so Claude can ask for their handles. */
  hidden: readonly string[];
  /** What our pages show for a handle of this type. */
  title(data: FieldData): string;
  /** Most documents one query reads. */
  readLimit: number;
}

const DEFAULT_READ_LIMIT = 500;

type Options = { extra?: true; list?: true; values?: Readonly<Record<string, string>> };
const value =
  (type: ScalarType) =>
  (label: string, options: Options = {}): FieldRule => ({ kind: "value", type, label, ...options });
const text = value("text");
const number = value("number");
const money = (label: string, options: Options = {}): FieldRule => ({
  ...number(label, options),
  money: true,
});
const flag = value("flag");
const date = value("date");
const ref = (
  to: RecordHandleType,
  label: string,
  options: { extra?: true; list?: true } = {}
): FieldRule => ({ kind: "ref", to, label, ...options });

const EXTRA = { extra: true } as const;
const LIST = { list: true } as const;

const PAYMENT_METHOD_LABELS = Object.fromEntries(
  Object.entries(PAYMENT_METHOD_INFO).map(([id, info]) => [id, info.label])
);
const DOCUMENT_LABELS = Object.fromEntries(
  Object.entries(BILL_DOCUMENT_INFO).map(([id, info]) => [id, info.label])
);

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
    { path: "referenceNumber", op: "==", value: Number(match[1]) * 10 + Number(match[2] ?? 0) },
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

const reference = (data: FieldData) =>
  typeof data.referenceNumber === "number"
    ? formatBillReference(data as unknown as BillReferenceFields)
    : null;

export const COLLECTIONS: Readonly<Record<CollectionName, CollectionSpec>> = {
  bills: {
    collection: "bills",
    handle: "bill",
    capability: "bills.read",
    description:
      "Bills in CHF. status is open, overdue, paid, cancelled, or beleg (collected on a " +
      "monthly bill, never payable itself: leave those out of sums of what is owed).",
    label: "Rechnungen",
    fields: {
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
      amount: money("Betrag"),
      created: date("Datum"),
      paidAt: date("Bezahlt am"),
      userId: ref("person", "Person"),
      document: {
        kind: "derived",
        type: "text",
        label: "Dokument",
        extra: true,
        values: DOCUMENT_LABELS,
        compute: (data) => billDocumentOf(data) as BillDocumentType,
      },
      paymentMethod: text("Zahlungsart", { ...EXTRA, values: PAYMENT_METHOD_LABELS }),
      paidVia: text("Bezahlt über", {
        ...EXTRA,
        values: {
          raisenow: "RaiseNow",
          ebanking: "E-Banking",
          free: "nichts zu zahlen",
          wallee_terminal: "Karte / TWINT",
        },
      }),
      source: text("Herkunft", {
        ...EXTRA,
        values: { checkout: "Besuch", "membership-renewal": "Verlängerung Mitgliedschaft" },
      }),
      checkouts: ref("visit", "Besuche", { ...EXTRA, ...LIST }),
      aggregatedIntoBillRef: ref("bill", "Sammelrechnung", EXTRA),
      supersededByBillRef: ref("bill", "Ersetzt durch", EXTRA),
      supersedesBillRef: ref("bill", "Ersetzt", EXTRA),
      cancelledAt: date("Storniert am", EXTRA),
      emailSentAt: date("Mail gesendet am", EXTRA),
    },
    hidden: ["cancellationReason", "correctionReason", "cancelledBy", "walleeReceiptText"],
    title: (data) => reference(data) ?? "Rechnung",
    readLimit: DEFAULT_READ_LIMIT,
  },

  visits: {
    collection: "checkouts",
    handle: "visit",
    capability: "visits.read",
    description:
      "Workshop visits and purchases. userId is empty for a visitor without an account; " +
      "persons lists everyone on the visit.",
    label: "Besuche",
    fields: {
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
      userId: ref("person", "Person"),
      usageType: text("Nutzung", { values: USAGE_TYPE_LABELS }),
      workshopsVisited: text("Werkstätten", { ...LIST, values: WORKSHOP_LABELS }),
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
      paymentMethod: text("Zahlungsart", { ...EXTRA, values: PAYMENT_METHOD_LABELS }),
      billRef: ref("bill", "Rechnung", EXTRA),
      persons: {
        kind: "map",
        list: true,
        extra: true,
        label: "Personen",
        fields: {
          userType: text("Tarif", { values: USER_TYPE_LABELS }),
          usageType: text("Nutzung", { values: USAGE_TYPE_LABELS }),
          entryFeeWaivedToday: flag("Gebühr heute schon bezahlt"),
          userRef: ref("person", "Konto"),
        },
      },
      source: text("Herkunft", {
        ...EXTRA,
        values: { "membership-renewal": "Verlängerung Mitgliedschaft" },
      }),
      cancelledAt: date("Storniert am", EXTRA),
      supersededByCheckoutRef: ref("visit", "Ersetzt durch", EXTRA),
      supersedesCheckoutRef: ref("visit", "Ersetzt", EXTRA),
    },
    hidden: ["notes", "cancellationReason", "cancelledBy"],
    title: onDay("Besuch vom", "created"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  visit_items: {
    collection: "items",
    handle: "visititem",
    capability: "visits.read",
    description: "The lines of one visit; needs the handle of that visit in `visit`.",
    label: "Positionen",
    fields: {
      catalogId: ref("article", "Artikel"),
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
    },
    hidden: ["description"],
    title: named("Position", "description"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  people: {
    collection: "users",
    handle: "person",
    capability: "people.read",
    description:
      "Accounts. Names and contact data are hidden; use the id handle for a person. A permission " +
      "only counts while active is true: one from a course holds during its windows.",
    label: "Personen",
    fields: {
      created: date("Konto seit"),
      userType: text("Tarif", { values: USER_TYPE_LABELS }),
      roles: text("Rollen", {
        ...LIST,
        values: { admin: "Admin", vereinsmitglied: "Vereinsmitglied" },
      }),
      activeMembership: ref("membership", "Mitgliedschaft"),
      usageGroups: text("Gruppen", {
        ...LIST,
        ...EXTRA,
        values: { volunteering: USAGE_TYPE_LABELS.volunteering, intern: USAGE_TYPE_LABELS.intern },
      }),
      permissions: {
        kind: "idMap",
        to: "permission",
        label: "Berechtigungen",
        extra: true,
        fields: {
          active: {
            kind: "derived",
            type: "flag",
            label: "Gilt jetzt",
            compute: (grant, nowMs) => isGrantActive(grant as unknown as PermissionGrant, nowMs),
          },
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
          grantedBy: ref("person", "Erteilt von"),
        },
      },
      termsAcceptedAt: date("Nutzungsbedingungen akzeptiert am", EXTRA),
    },
    hidden: ["firstName", "lastName", "email", "phone", "billingAddress"],
    title: (data) =>
      formatFullName(data as { firstName?: string; lastName?: string }) ||
      named("Ohne Namen", "email")(data),
    readLimit: DEFAULT_READ_LIMIT,
  },

  memberships: {
    collection: "memberships",
    handle: "membership",
    capability: "people.read",
    description: "Memberships of the association. members includes the owner.",
    label: "Mitgliedschaften",
    fields: {
      type: text("Art", { values: { single: "Einzel", family: "Familie" } }),
      status: text("Status", {
        values: { active: "aktiv", expired: "abgelaufen", cancelled: "gekündigt" },
      }),
      validUntil: date("Gültig bis"),
      ownerUserId: ref("person", "Inhaber*in"),
      members: ref("person", "Mitglieder", LIST),
      autoRenew: flag("Verlängert sich"),
      lastPaidAt: date("Zuletzt verrechnet", EXTRA),
      created: date("Beginn", EXTRA),
      paymentCheckouts: ref("visit", "Zahlungen", { ...EXTRA, ...LIST }),
      pendingRenewalBill: ref("bill", "Offene Verlängerung", EXTRA),
    },
    hidden: ["notes"],
    title: onDay("Mitgliedschaft bis", "validUntil"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  machine_time: {
    collection: "usage_machine",
    handle: "machinetime",
    capability: "usage.read",
    description: "Machine sessions. billableSeconds is what was charged.",
    label: "Maschinenzeiten",
    fields: {
      userId: ref("person", "Person"),
      machine: ref("machine", "Maschine"),
      workshop: text("Werkstatt", { values: WORKSHOP_LABELS }),
      startTime: date("Beginn"),
      endTime: date("Ende"),
      billableSeconds: number("Verrechnete Sekunden"),
      activeSeconds: number("Aktive Sekunden", EXTRA),
      checkoutItemRef: ref("visititem", "Position", EXTRA),
      notBilledReason: text("Nicht verrechnet", {
        ...EXTRA,
        values: { after_verified_payment: "nach der Zahlung eingetroffen" },
      }),
    },
    hidden: [],
    title: onDay("Maschinenzeit vom", "startTime"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  machines: {
    collection: "machine",
    handle: "machine",
    capability: "machines.read",
    description: "Machines. blocked is set while an admin has taken one out of service.",
    label: "Maschinen",
    fields: {
      name: text("Name"),
      workshop: text("Werkstatt", { values: WORKSHOP_LABELS }),
      requiredPermission: ref("permission", "Nötige Berechtigungen", LIST),
      checkoutTemplateId: ref("article", "Artikel"),
      blocked: {
        kind: "map",
        label: "Gesperrt",
        fields: {
          kind: text("Grund", { values: { problem: "Problem", maintenance: "Wartung" } }),
          at: date("Seit"),
        },
      },
    },
    hidden: [],
    title: named("Maschine"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  machine_reports: {
    collection: "machine_reports",
    handle: "report",
    capability: "machines.read",
    description: "Problems people reported about a machine. The message itself is hidden.",
    label: "Meldungen",
    fields: {
      machine: ref("machine", "Maschine"),
      status: text("Status", { values: { open: "offen", done: "erledigt" } }),
      created: date("Gemeldet am"),
      resolvedAt: date("Erledigt am"),
      userId: ref("person", "Person"),
    },
    hidden: ["message", "reporterName"],
    title: onDay("Meldung vom", "created"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  permissions: {
    collection: "permission",
    handle: "permission",
    capability: "machines.read",
    description: "What a person can be allowed to do, such as using the laser cutter.",
    label: "Berechtigungen",
    fields: { name: text("Name"), description: text("Beschreibung") },
    hidden: [],
    title: named("Berechtigung"),
    readLimit: DEFAULT_READ_LIMIT,
  },

  catalog: {
    collection: "catalog",
    handle: "article",
    capability: "catalog.read",
    description:
      "What can be bought: material, machine time, memberships. Prices are in CHF per variant. " +
      "Most of it comes from a price-list workbook, so it cannot be changed here.",
    label: "Katalog",
    fields: {
      code: text("Code"),
      name: text("Name"),
      workshops: text("Werkstätten", LIST),
      category: text("Kategorie", LIST),
      active: flag("Aktiv"),
      variants: {
        kind: "map",
        list: true,
        label: "Varianten",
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
    hidden: [],
    title: named("Artikel"),
    // Small and public; a search has to look at all of it.
    readLimit: 2000,
  },

  price_lists: {
    collection: "price_lists",
    handle: "pricelist",
    capability: "catalog.read",
    description: "Printed price lists and the catalog items on each.",
    label: "Preislisten",
    fields: {
      name: text("Name"),
      active: flag("Aktiv"),
      footer: text("Fusszeile", EXTRA),
      generatedAt: date("Gedruckt am"),
      items: { kind: "id", to: "article", list: true, extra: true, label: "Artikel" },
    },
    hidden: [],
    title: named("Preisliste"),
    readLimit: DEFAULT_READ_LIMIT,
  },
};

export const COLLECTION_NAMES = Object.keys(COLLECTIONS) as CollectionName[];

const BY_HANDLE = new Map(Object.values(COLLECTIONS).map((spec) => [spec.handle, spec]));

export function specOfHandle(type: RecordHandleType): CollectionSpec {
  return BY_HANDLE.get(type)!;
}

/**
 * The collection a document belongs to, or null if it cannot be queried.
 * By the whole path: `items` also names other subcollections some day.
 */
export function specOfPath(path: string): CollectionSpec | null {
  const parts = path.split("/");
  if (parts.length === 4) {
    return parts[0] === "checkouts" && parts[2] === "items" ? COLLECTIONS.visit_items : null;
  }
  if (parts.length !== 2) return null;
  const spec = Object.values(COLLECTIONS).find((s) => s.collection === parts[0]);
  return spec && spec !== COLLECTIONS.visit_items ? spec : null;
}

/**
 * The rule for a dotted path. "list" = the path leads into the entries of a
 * list, which have no single value.
 */
export function ruleAt(spec: CollectionSpec, path: string): FieldRule | "list" | undefined {
  let fields: Readonly<Record<string, FieldRule>> | undefined = spec.fields;
  let rule: FieldRule | undefined;
  for (const segment of path.split(".")) {
    if (rule) {
      if (rule.kind === "idMap" || (rule.kind === "map" && rule.list)) return "list";
      fields = rule.kind === "map" ? rule.fields : undefined;
    }
    rule = fields && hasOwn(fields, segment) ? fields[segment] : undefined;
    if (!rule) return undefined;
  }
  return rule;
}
