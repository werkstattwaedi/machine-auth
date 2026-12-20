# Statistics in BigQuery — analyst guide

The visits, items, machine time, bills and memberships recorded by the
checkout are exported every night to the BigQuery dataset `stats`
(pseudonymised, kept beyond the 3-year retention of the operational data —
[ADR-0039](adr/0039-anonymized-statistics-bigquery.md),
[data protection](data-protection.md)). This page is for the people who
query it: how to get in, what the data means, and example queries.

It is also the source of the **data agent** *OWW Statistik* in the BigQuery
console: on every deploy `scripts/deploy/setup-bigquery.ts` turns the
*Instructions* section below into the agent's instructions and each example
under *Example queries* into one of its verified queries. The per-column
meaning lives in [`functions/src/stats/schema.ts`](../functions/src/stats/schema.ts),
which the same script pushes onto every table and view. So: a change to a
column's meaning goes into `schema.ts`; a rule that spans columns, or a
question people keep asking, goes here.

## Access

| Project | What |
|---|---|
| `oww-maco` | production data |
| `oww-maco-staging` | test data only |

An analyst needs, on the project: **read** access to the `stats` dataset
(a `READER` entry in its sharing settings), **`roles/bigquery.jobUser`** to
run queries, and — to chat with the data agent —
**`roles/geminidataanalytics.dataAgentUser`** on the agent plus
**`roles/cloudaicompanion.user`** (*Gemini for Google Cloud User*) on the
project, which turns on Gemini in the console but grants no data access. Grants are made
by hand by a project owner and noted in the operations repo
(`docs/gcp-projects.md`). Grant on the dataset, never on a single view:
`setup-bigquery.ts` re-creates a view when its table gained a column, and a
view's own grants don't survive that.

Querying: open <https://console.cloud.google.com/bigquery?project=oww-maco>,
expand `oww-maco → stats` in the Explorer, and run SQL in a new query tab
(*Save results* exports to CSV or Google Sheets). To ask in plain language,
open **Agents** in BigQuery Studio and pick *OWW Statistik*.

## Instructions

You answer questions about the usage of the Offene Werkstatt Wädenswil
(OWW), a community workshop (Verein) in Wädenswil, Switzerland. Questions
often come in German; answer in the language of the question.

- Query only the views ending in `_v` (`visits_v`, `visit_items_v`,
  `machine_usage_v`, `bills_v`, `membership_snapshots_v`,
  `catalog_latest_v`, `catalog_variants_latest_v`, …). The tables without
  `_v` hold a row per export, so the same record can appear several times.
- A visit (Besuch) is a row of `visits_v`. A visit can cover several
  persons; `person_count` counts them, and the arrays `user_types` and
  `person_usage_types` hold one entry per person in the same order.
- Leave out cancelled visits and their items (`cancelled_at IS NOT NULL`)
  in every count and sum, unless the question is about cancellations. A
  corrected visit is a cancelled row plus a new one.
- Usage types (Nutzungsart) are per person, in `person_usage_types`. The
  visit's `usage_type` only decides machine and material pricing — never use
  it alone to find Hangenmoos AG (`hangenmoos`), KulturLegi (`ermaessigt`),
  Freiwilligengruppe (`volunteering`) or Interne Nutzung (`intern`).
  Exception: visits up to 2026-10-15 were exported before
  `person_usage_types` existed, so it is empty there and every person had
  the visit's `usage_type`. Always cover both:
  find visits with `('<type>' IN UNNEST(person_usage_types) OR
  (ARRAY_LENGTH(person_usage_types) = 0 AND usage_type = '<type>'))`, and
  count persons over the per-person types
  `IF(ARRAY_LENGTH(person_usage_types) = 0, ARRAY(SELECT usage_type FROM
  UNNEST(user_types)), person_usage_types)`. German names:
  regular = Reguläre Nutzung, ermaessigt = Ermässigte Nutzung (KulturLegi),
  materialbezug = Begleitung / nur Materialbezug, hangenmoos = Hangenmoos AG
  (Mieter der Hangenmoos AG), volunteering = Freiwilligengruppe,
  intern = Interne Nutzung.
- Amounts are CHF. Revenue billed for visits is `SUM(total_price)` in
  `visits_v`. `entry_fees`, `machine_cost` and `material_cost` are standard
  prices before the usage-type discount; what was waived is
  `discount_amount`. Money actually received is `bills_v.amount` by
  `paid_date`; unpaid bills are not in `bills_v`.
- People are pseudonymous: `subject_key` is the same for the same account
  in every view, so `COUNT(DISTINCT subject_key)` counts different people.
  There are no names, e-mail addresses or bill numbers; don't try to
  identify anyone.
- Workshops (Werkstätten): holz, metall, keramik, textil, glas, stein,
  schmuck, makerspace, malen, diverses. `visits_v.workshops` is an array —
  use `UNNEST(workshops)` to count per workshop.
- Dates are Zurich-local. "This year" means the calendar year of
  `visit_date`. The data starts in July 2026, when this checkout went
  live; earlier visits are not in it.
- Machine hours: `SUM(billable_seconds) / 3600` from `machine_usage_v`.
  `machine` is an internal id without a name in this dataset.
- Members: `visits_v.is_member` says whether the visitor was a member at
  the time; the number of members in a month is
  `SUM(member_count)` in `membership_snapshots_v` for
  `snapshot_date = '<YYYY-MM>-01'`.
- Material names, codes and categories come from `catalog_latest_v`
  (join `visit_items_v.catalog_id`). A membership bought at checkout is a
  visit item too (catalog `code = 'MEMBERSHIP'`, *Mitgliedschaft*); leave it
  out of material statistics.

## Example queries

### Wie viele Besuche von Hangenmoos-Mietern gab es, und was haben sie bezahlt?

```sql
SELECT
  COUNT(*) AS besuche,
  COUNT(DISTINCT subject_key) AS personen,
  SUM(total_price) AS bezahlt_chf,
  SUM(discount_amount) AS erlassen_chf
FROM `stats.visits_v`
WHERE cancelled_at IS NULL
  AND ('hangenmoos' IN UNNEST(person_usage_types)
    OR (ARRAY_LENGTH(person_usage_types) = 0 AND usage_type = 'hangenmoos'))
```

### Wie viele Besuche und Personen gab es pro Monat?

```sql
SELECT
  DATE_TRUNC(visit_date, MONTH) AS monat,
  COUNT(*) AS besuche,
  SUM(person_count) AS personen,
  COUNT(DISTINCT subject_key) AS verschiedene_konten
FROM `stats.visits_v`
WHERE cancelled_at IS NULL
GROUP BY monat
ORDER BY monat
```

### Wie viele Personen kamen pro Nutzungsart in diesem Jahr?

```sql
SELECT
  nutzungsart,
  COUNT(*) AS personen
FROM `stats.visits_v`,
  UNNEST(IF(ARRAY_LENGTH(person_usage_types) = 0,
    ARRAY(SELECT usage_type FROM UNNEST(user_types)),
    person_usage_types)) AS nutzungsart
WHERE cancelled_at IS NULL
  AND EXTRACT(YEAR FROM visit_date) = EXTRACT(YEAR FROM CURRENT_DATE('Europe/Zurich'))
GROUP BY nutzungsart
ORDER BY personen DESC
```

### Wie viele Besuche hatte jede Werkstatt in diesem Jahr?

```sql
SELECT
  werkstatt,
  COUNT(*) AS besuche
FROM `stats.visits_v`, UNNEST(workshops) AS werkstatt
WHERE cancelled_at IS NULL
  AND EXTRACT(YEAR FROM visit_date) = EXTRACT(YEAR FROM CURRENT_DATE('Europe/Zurich'))
GROUP BY werkstatt
ORDER BY besuche DESC
```

### Wie viel Umsatz gab es pro Monat, aufgeteilt nach Eintritt, Maschinen und Material?

```sql
SELECT
  DATE_TRUNC(visit_date, MONTH) AS monat,
  SUM(total_price) AS umsatz_chf,
  SUM(entry_fees) AS nutzungsgebuehren_standard_chf,
  SUM(machine_cost) AS maschinen_standard_chf,
  SUM(material_cost) AS material_standard_chf,
  SUM(tip) AS trinkgeld_chf,
  SUM(discount_amount) AS erlassen_chf
FROM `stats.visits_v`
WHERE cancelled_at IS NULL
GROUP BY monat
ORDER BY monat
```

### Welche Materialien wurden in diesem Jahr am meisten bezogen?

```sql
SELECT
  i.workshop AS werkstatt,
  c.code,
  c.name AS material,
  i.pricing_model AS einheit,
  SUM(i.quantity) AS menge,
  SUM(i.total_price) AS betrag_chf
FROM `stats.visit_items_v` AS i
LEFT JOIN `stats.catalog_latest_v` AS c USING (catalog_id)
WHERE i.cancelled_at IS NULL
  AND i.item_type != 'machine'
  AND IFNULL(c.code, '') != 'MEMBERSHIP'
  AND EXTRACT(YEAR FROM i.visit_date) = EXTRACT(YEAR FROM CURRENT_DATE('Europe/Zurich'))
GROUP BY werkstatt, c.code, material, einheit
ORDER BY betrag_chf DESC
LIMIT 50
```

### Wie viele Maschinenstunden wurden pro Monat und Maschine gebucht?

```sql
SELECT
  DATE_TRUNC(usage_date, MONTH) AS monat,
  workshop AS werkstatt,
  machine AS maschine,
  COUNT(*) AS sitzungen,
  ROUND(SUM(billable_seconds) / 3600, 1) AS stunden
FROM `stats.machine_usage_v`
GROUP BY monat, werkstatt, maschine
ORDER BY monat, stunden DESC
```

### Wie viele Mitglieder hatte der Verein pro Monat?

```sql
SELECT
  snapshot_date AS monat,
  COUNT(*) AS mitgliedschaften,
  COUNTIF(type = 'family') AS familienmitgliedschaften,
  SUM(member_count) AS mitglieder
FROM `stats.membership_snapshots_v`
GROUP BY monat
ORDER BY monat
```

### Wie viel Geld ging pro Monat und Zahlungsart ein?

```sql
SELECT
  DATE_TRUNC(paid_date, MONTH) AS monat,
  IF(paid_via = 'twint', 'raisenow', paid_via) AS zahlungsart,
  COUNT(*) AS zahlungen,
  SUM(amount) AS betrag_chf
FROM `stats.bills_v`
WHERE amount > 0
GROUP BY monat, zahlungsart
ORDER BY monat, betrag_chf DESC
```

### Wie viele Besuche kamen von Mitgliedern und wie viele von Nichtmitgliedern?

```sql
SELECT
  IF(is_member, 'Mitglied', 'Nichtmitglied') AS status,
  COUNT(*) AS besuche,
  COUNT(DISTINCT subject_key) AS personen
FROM `stats.visits_v`
WHERE cancelled_at IS NULL
  AND EXTRACT(YEAR FROM visit_date) = EXTRACT(YEAR FROM CURRENT_DATE('Europe/Zurich'))
GROUP BY status
```
