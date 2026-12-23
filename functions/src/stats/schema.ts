// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * BigQuery statistics dataset — table + view definitions (ADR-0039).
 *
 * Single source of truth consumed by the export job's row builders, the
 * idempotent `scripts/deploy/setup-bigquery.ts` provisioner, and the integration
 * tests. Deliberately dependency-free (no firebase imports) so the setup
 * script can import it from the `scripts/` package.
 *
 * All tables are append-only with `doc_id` + `exported_at`; the `*_v` view
 * per table dedups to the latest row per `doc_id`, which makes re-exports
 * and crash-duplicates harmless (no MERGE, no streaming-buffer DML).
 * Analysts query only the views.
 *
 * The descriptions are written for the people querying the dataset (and for
 * the Gemini assistants in the BigQuery console, which read them): what a
 * column means for the Werkstatt, its values, and how not to misuse it.
 * `setup-bigquery.ts` pushes them onto the tables and the `*_v` views on
 * every deploy, and `scripts/deploy/stats-agent.test.ts` refuses a column
 * without one. Cross-column
 * guidance and example queries live in `docs/statistics.md`.
 *
 * Privacy invariants (subject tables; the catalog snapshots hold no subject data):
 * - No names, emails, addresses, tag UIDs, referenceNumbers, or storagePaths.
 * - `subject_key` is the HMAC pseudonym from `privacy/subject_key.ts`.
 * - Event timestamps are truncated to the hour (re-identification hardening);
 *   dates are Zurich-local.
 */

export interface StatsField {
  name: string;
  type: "STRING" | "DATE" | "TIMESTAMP" | "INT64" | "NUMERIC" | "BOOL";
  mode?: "NULLABLE" | "REQUIRED" | "REPEATED";
  description: string;
}

export interface StatsTableDef {
  name: string;
  /** What one row of the `*_v` view is, for analysts. */
  description: string;
  /** DATE column used for time partitioning. */
  partitionField: string;
  clusterFields: string[];
  fields: StatsField[];
}

const BOOKKEEPING: StatsField[] = [
  { name: "doc_id", type: "STRING", mode: "REQUIRED", description: "Id of the source record; unique per row in the *_v view." },
  { name: "exported_at", type: "TIMESTAMP", mode: "REQUIRED", description: "When this row was exported. Bookkeeping only — not the time of the event." },
];

const SUBJECT_KEY_DESCRIPTION =
  "Pseudonymous id of the account (HMAC, no name behind it in this dataset). The same account has the same key in every stats table, so COUNT(DISTINCT subject_key) counts different people. NULL when there is no account.";

const WORKSHOP_VALUES =
  "holz, metall, keramik, textil, glas, stein, schmuck, makerspace, malen, diverses";

const CANCELLED_AT_DESCRIPTION =
  "Set (hour-truncated) when an admin cancelled (storniert) the visit, e.g. to correct it — the corrected visit is a new row. The row stays so history is complete; filter WHERE cancelled_at IS NULL for counts and amounts.";

export const STATS_TABLES: StatsTableDef[] = [
  {
    name: "visits",
    description:
      "One row per visit (Besuch) to the Offene Werkstatt Wädenswil (OWW): a checkout that was closed and billed. A visit can cover several persons (an account holder plus the people they brought); per-person attributes are the arrays user_types and person_usage_types. Amounts in CHF. Contains cancelled visits — exclude them with cancelled_at IS NULL.",
    partitionField: "visit_date",
    clusterFields: ["usage_type", "is_member"],
    fields: [
      ...BOOKKEEPING,
      { name: "visit_date", type: "DATE", mode: "REQUIRED", description: "Date of the visit (Zurich, the day the checkout was closed). Use it for timelines and per-month / per-year figures." },
      { name: "closed_at", type: "TIMESTAMP", description: "When the visit was closed, truncated to the hour (privacy)." },
      { name: "subject_key", type: "STRING", description: `${SUBJECT_KEY_DESCRIPTION} A visit with several persons has one key: the account holder's.` },
      { name: "is_registered", type: "BOOL", description: "TRUE when the visit was billed to a registered account." },
      { name: "usage_type", type: "STRING", description: "Usage type of the visit as a whole, which only decides how machine time and material are priced: regular, materialbezug (nobody worked — only came along or bought material), intern, volunteering. To find Hangenmoos AG or KulturLegi (ermaessigt) visitors use person_usage_types, which is per person — except on visits up to 2026-10-15, where person_usage_types is empty and this column held the type of every person on the visit (hangenmoos and ermaessigt included)." },
      { name: "workshops", type: "STRING", mode: "REPEATED", description: `Workshops (Werkstätten) the visit used, from its line items: ${WORKSHOP_VALUES}. A visit can use several; count per workshop with UNNEST(workshops).` },
      { name: "person_count", type: "INT64", description: "Number of persons on the visit, the account holder included." },
      { name: "user_types", type: "STRING", mode: "REPEATED", description: "One entry per person: erwachsen (adult), kind (child under 18), firma (company). Same order as person_usage_types." },
      { name: "person_usage_types", type: "STRING", mode: "REPEATED", description: "One entry per person: that person's usage type (Nutzungsart) — regular (Reguläre Nutzung), ermaessigt (Ermässigte Nutzung, KulturLegi), materialbezug (Begleitung / nur Materialbezug), hangenmoos (tenant of the Hangenmoos AG), volunteering (Freiwilligengruppe), intern (Interne Nutzung). The column to use for 'visits or persons of usage type X'. EMPTY on visits up to 2026-10-15 (exported before it existed): there every person had the visit's usage_type, so filter WHERE 'hangenmoos' IN UNNEST(person_usage_types) OR (ARRAY_LENGTH(person_usage_types) = 0 AND usage_type = 'hangenmoos'). Same order as user_types." },
      { name: "is_member", type: "BOOL", description: "TRUE when the account held an active OWW membership (Mitgliedschaft) when the row was exported, normally the day after the visit." },
      { name: "total_price", type: "NUMERIC", description: "What the visit was billed in CHF, after the usage-type discounts (net). Use this for revenue." },
      { name: "entry_fees", type: "NUMERIC", description: "Usage fees (Nutzungsgebühr) at the standard price in CHF, BEFORE the usage-type discount — so it is not what was charged. A person who already paid the fee earlier that day counts 0. What was waived is in discount_amount." },
      { name: "machine_cost", type: "NUMERIC", description: "Machine time at the standard price in CHF, before the usage-type discount." },
      { name: "material_cost", type: "NUMERIC", description: "Material and services at the standard price in CHF, before the usage-type discount." },
      { name: "tip", type: "NUMERIC", description: "Voluntary contribution (Trinkgeld) in CHF." },
      { name: "discount_amount", type: "NUMERIC", description: "CHF waived by the persons' usage types: entry_fees + machine_cost + material_cost + tip − total_price. 0 for regular visits." },
      { name: "cancelled_at", type: "TIMESTAMP", description: CANCELLED_AT_DESCRIPTION },
    ],
  },
  {
    name: "visit_items",
    description:
      "One row per line item of a visit: material, machine time or a service. Join to visits_v on checkout_id = visits_v.doc_id; to the catalog on catalog_id. Prices in CHF before the visit's usage-type discount. Contains the items of cancelled visits — exclude them with cancelled_at IS NULL.",
    partitionField: "visit_date",
    clusterFields: ["workshop", "catalog_id"],
    fields: [
      ...BOOKKEEPING,
      { name: "checkout_id", type: "STRING", mode: "REQUIRED", description: "The visit this line belongs to; joins visits_v.doc_id." },
      { name: "visit_date", type: "DATE", mode: "REQUIRED", description: "Date of the visit (Zurich)." },
      { name: "subject_key", type: "STRING", description: SUBJECT_KEY_DESCRIPTION },
      { name: "workshop", type: "STRING", description: `Workshop the line belongs to: ${WORKSHOP_VALUES}.` },
      { name: "item_type", type: "STRING", description: "material | machine | service. A service (e.g. a fee for using a facility) is billed like material." },
      { name: "catalog_id", type: "STRING", description: "Catalog item; join catalog_latest_v.catalog_id for its name, code and category. NULL for free-form lines." },
      { name: "variant_id", type: "STRING", description: "Catalog variant (size, cut, …); join catalog_variants_latest_v on (catalog_id, variant_id) for its label. NULL for free-form lines." },
      { name: "pricing_model", type: "STRING", description: "Unit of quantity: weight (kg), area (m²), length (m), count (pieces), sla (litres of resin), time (hours of machine time), direct (flat price per piece)." },
      { name: "quantity", type: "NUMERIC", description: "Amount in the unit given by pricing_model (machine time: hours)." },
      { name: "unit_price", type: "NUMERIC", description: "Price per unit in CHF (the member price where one applied), before the usage-type discount." },
      { name: "total_price", type: "NUMERIC", description: "quantity × unit_price in CHF, before the usage-type discount." },
      { name: "origin", type: "STRING", description: "How the line was added: nfc (machine time recorded by a machine terminal), manual (entered at checkout), qr (scanned from a price list)." },
      { name: "cancelled_at", type: "TIMESTAMP", description: CANCELLED_AT_DESCRIPTION },
    ],
  },

  {
    name: "machine_usage",
    description:
      "One row per machine session recorded by a machine terminal (badge tap to release the machine, until it is released again). Not linked to a visit row; the machine time it billed appears in visit_items_v as an item_type = 'machine' line with origin = 'nfc'.",
    partitionField: "usage_date",
    clusterFields: ["machine"],
    fields: [
      ...BOOKKEEPING,
      { name: "usage_date", type: "DATE", mode: "REQUIRED", description: "Date of the session (Zurich, the day it ended)." },
      { name: "subject_key", type: "STRING", description: SUBJECT_KEY_DESCRIPTION },
      { name: "machine", type: "STRING", description: "Internal machine id. The dataset holds no machine names; group by it and ask the maintainer which machine an id is." },
      { name: "workshop", type: "STRING", description: `Workshop of the machine: ${WORKSHOP_VALUES}.` },
      { name: "start_time", type: "TIMESTAMP", description: "Session start, truncated to the hour (privacy)." },
      { name: "end_time", type: "TIMESTAMP", description: "Session end, truncated to the hour (privacy)." },
      { name: "active_seconds", type: "INT64", description: "Seconds the machine was actually running, on machines that sense it; 0 on the others." },
      { name: "billable_seconds", type: "INT64", description: "Seconds of machine time billed: the running time on machines that sense it, the whole session otherwise. SUM(billable_seconds) / 3600 = machine hours." },
    ],
  },
  {
    name: "bills",
    description:
      "One row per PAID bill: Rechnung, Sammelrechnung (monthly collective invoice), Beleg or Quittung, including membership renewals. Answers 'what was paid when and how'. Unpaid bills are missing, so for what visits were billed use visits_v.total_price. A Beleg that goes on a Sammelrechnung is never marked paid itself, so sums don't count it twice. Deliberately holds no bill number (privacy).",
    partitionField: "paid_date",
    clusterFields: ["paid_via"],
    fields: [
      ...BOOKKEEPING,
      { name: "paid_date", type: "DATE", mode: "REQUIRED", description: "Date the bill was paid (Zurich)." },
      { name: "paid_at", type: "TIMESTAMP", description: "When the bill was paid." },
      { name: "subject_key", type: "STRING", description: SUBJECT_KEY_DESCRIPTION },
      { name: "amount", type: "NUMERIC", description: "Amount paid in CHF." },
      { name: "paid_via", type: "STRING", description: "How it was paid: raisenow (TWINT paylink), ebanking (bank transfer of a QR bill), wallee_terminal (card/TWINT terminal at the kiosk), wallee_web (online on the person's own device), free (nothing to pay, CHF 0). Rows before 2026-10-12 say twint for raisenow." },
      { name: "kind", type: "STRING", description: "Legacy, always invoice in practice: a Beleg collected on the Sammelrechnung (beleg) is never paid itself, so it never reaches this table. Use document instead." },
      { name: "document", type: "STRING", description: "rechnung | sammelrechnung | beleg | quittung. NULL on rows exported before the field existed." },
      { name: "payment_method", type: "STRING", description: "Payment method the person chose at checkout. NULL for CHF 0 and on older rows." },
      { name: "source", type: "STRING", description: "checkout (a visit) | membership-renewal (yearly membership fee)." },
    ],
  },
  {
    name: "membership_snapshots",
    description:
      "One row per active membership (Mitgliedschaft) per month: a snapshot taken at the start of each month. Count members in a month with SUM(member_count) WHERE snapshot_date = 'YYYY-MM-01'.",
    partitionField: "snapshot_date",
    clusterFields: ["type"],
    fields: [
      ...BOOKKEEPING,
      { name: "snapshot_date", type: "DATE", mode: "REQUIRED", description: "First day of the month the snapshot belongs to." },
      { name: "type", type: "STRING", description: "single (Einzelmitgliedschaft) | family (Familienmitgliedschaft)." },
      { name: "member_count", type: "INT64", description: "Persons covered by the membership (1 for single, the family members for family)." },
      { name: "owner_subject_key", type: "STRING", description: `Membership holder. ${SUBJECT_KEY_DESCRIPTION}` },
      { name: "valid_until", type: "DATE", description: "Last day the membership is paid for." },
    ],
  },
  // Catalog snapshots carry no subject data (no subject_key): they are the
  // dimension tables that visit_items.catalog_id / variant_id join against.
  // Taken weekly and keyed by snapshot date, so the full history (renames,
  // re-categorisations, price changes) stays queryable.
  {
    name: "catalog_snapshots",
    description:
      "The catalog (material, machines, services) as it was each week: one row per item per weekly snapshot (Sunday, Zurich). For the current names use catalog_latest_v.",
    partitionField: "snapshot_date",
    clusterFields: ["catalog_id"],
    fields: [
      ...BOOKKEEPING,
      { name: "snapshot_date", type: "DATE", mode: "REQUIRED", description: "The Sunday (Zurich) the snapshot belongs to." },
      { name: "catalog_id", type: "STRING", mode: "REQUIRED", description: "Catalog item id; joins visit_items_v.catalog_id." },
      { name: "code", type: "STRING", description: "4-digit item code from the price list; stable, never reused." },
      { name: "name", type: "STRING", description: "Display name of the item." },
      { name: "label_name", type: "STRING", description: "Name printed on the shelf label." },
      { name: "label_mass", type: "STRING", description: "Dimensions printed on the shelf label." },
      { name: "description", type: "STRING", description: "Free-text description of the item." },
      { name: "workshops", type: "STRING", mode: "REPEATED", description: `Workshops that offer the item: ${WORKSHOP_VALUES}.` },
      { name: "category", type: "STRING", mode: "REPEATED", description: "Category path from top to bottom, e.g. [Kategorie, Unterkategorie]." },
      { name: "item_type", type: "STRING", description: "material | machine | service. A service is billed like material." },
      { name: "active", type: "BOOL", description: "FALSE when the item was retired from the catalog." },
      { name: "user_can_add", type: "BOOL", description: "TRUE when visitors can add the item to their checkout themselves." },
    ],
  },
  {
    name: "catalog_variant_snapshots",
    description:
      "The priced variants (sizes, cuts, …) of each catalog item as they were each week: one row per variant per weekly snapshot (Sunday, Zurich). For the current ones use catalog_variants_latest_v.",
    partitionField: "snapshot_date",
    clusterFields: ["catalog_id", "variant_id"],
    fields: [
      ...BOOKKEEPING,
      { name: "snapshot_date", type: "DATE", mode: "REQUIRED", description: "The Sunday (Zurich) the snapshot belongs to." },
      { name: "catalog_id", type: "STRING", mode: "REQUIRED", description: "Catalog item id; joins visit_items_v.catalog_id." },
      { name: "variant_id", type: "STRING", mode: "REQUIRED", description: "Variant id; joins visit_items_v.variant_id together with catalog_id." },
      { name: "variant_index", type: "INT64", description: "Position among the item's variants; 0 is the base variant." },
      { name: "label", type: "STRING", description: "Variant label shown at checkout." },
      { name: "pricing_model", type: "STRING", description: "Unit the variant is sold in: weight (kg), area (m²), length (m), count (pieces), sla (litres), time (hours), direct (flat)." },
      { name: "price_default", type: "NUMERIC", description: "Standard price per unit in CHF." },
      { name: "price_member", type: "NUMERIC", description: "Member price per unit in CHF; NULL when members pay the standard price." },
    ],
  },
];

/** A view beyond the per-table dedup views, provisioned by setup-bigquery. */
export interface StatsViewDef {
  name: string;
  description: string;
  /** The table whose column descriptions the view's columns carry. */
  fieldsFrom: string;
  query: (datasetId: string) => string;
}

/**
 * "Current catalog" views: the latest known row per item / variant across
 * all snapshots. Deliberately not "rows of the newest snapshot" — an item
 * deleted from Firestore drops out of new snapshots, but past visit_items
 * still reference it and must keep joining.
 */
export const STATS_EXTRA_VIEWS: StatsViewDef[] = [
  {
    name: "catalog_latest_v",
    description:
      "The catalog as last seen: one row per catalog item (material, machine, service), from its newest weekly snapshot — items deleted since are kept so old visit items still join. Join visit_items_v.catalog_id for item names, codes and categories.",
    fieldsFrom: "catalog_snapshots",
    query: (datasetId) =>
      `SELECT * EXCEPT (row_rank) FROM (\n` +
      `  SELECT *, ROW_NUMBER() OVER (PARTITION BY catalog_id ORDER BY snapshot_date DESC) AS row_rank\n` +
      `  FROM \`${datasetId}.${viewName("catalog_snapshots")}\`\n` +
      `) WHERE row_rank = 1`,
  },
  {
    name: "catalog_variants_latest_v",
    description:
      "The catalog variants as last seen: one row per variant of a catalog item, from its newest weekly snapshot. Join visit_items_v on (catalog_id, variant_id) for variant labels and prices.",
    fieldsFrom: "catalog_variant_snapshots",
    query: (datasetId) =>
      `SELECT * EXCEPT (row_rank) FROM (\n` +
      `  SELECT *, ROW_NUMBER() OVER (PARTITION BY catalog_id, variant_id ORDER BY snapshot_date DESC) AS row_rank\n` +
      `  FROM \`${datasetId}.${viewName("catalog_variant_snapshots")}\`\n` +
      `) WHERE row_rank = 1`,
  },
];

/** Name of the dedup view for a table. */
export function viewName(tableName: string): string {
  return `${tableName}_v`;
}

/** Description of the raw append-only table (analysts use the view). */
export function rawTableDescription(def: StatsTableDef): string {
  return (
    `Raw export, not for analysis: a record re-exported appears once per export. ` +
    `Query ${viewName(def.name)} instead (one row per record). ${def.description}`
  );
}

/** A column as BigQuery reports it in table metadata. */
export interface LiveField {
  name: string;
  description?: string;
  [key: string]: unknown;
}

/**
 * The live schema with every column's description set from the definition.
 * Columns the definition doesn't know (none today) keep theirs. BigQuery
 * accepts a schema patch on a table or view only when names, types and
 * modes match, so everything but the description is passed through as is.
 */
export function withDescriptions(
  live: LiveField[],
  defs: StatsField[],
): { fields: LiveField[]; changed: boolean } {
  const byName = new Map(defs.map((d) => [d.name, d.description]));
  let changed = false;
  const fields = live.map((f) => {
    const description = byName.get(f.name);
    if (description === undefined || f.description === description) return f;
    changed = true;
    return { ...f, description };
  });
  return { fields, changed };
}

/**
 * Standard-SQL body of the dedup view: latest exported row per doc_id.
 * Dataset-qualified so the view works regardless of default project.
 */
export function dedupViewQuery(datasetId: string, tableName: string): string {
  return (
    `SELECT * EXCEPT (row_rank) FROM (\n` +
    `  SELECT *, ROW_NUMBER() OVER (PARTITION BY doc_id ORDER BY exported_at DESC) AS row_rank\n` +
    `  FROM \`${datasetId}.${tableName}\`\n` +
    `) WHERE row_rank = 1`
  );
}
