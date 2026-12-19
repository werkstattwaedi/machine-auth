#!/usr/bin/env npx tsx
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Idempotent BigQuery provisioning for the stats export (ADR-0039).
 *
 * Creates the dataset (europe-west6), the append-only tables, the
 * `*_v` dedup views, and the extra views (e.g. `catalog_latest_v`) from the single source of truth in
 * `functions/src/stats/schema.ts`. Safe to re-run: existing datasets are
 * left untouched, existing tables get any NULLABLE column the schema has
 * gained appended (never dropped or retyped), and view queries are updated
 * in place — so schema evolution ships by re-running this script. Run it
 * BEFORE deploying functions that emit a new column: the sink inserts with
 * `skipInvalidRows: false`, so an unknown column fails the whole batch.
 *
 * It also keeps the analyst-facing metadata current: every table, view and
 * column gets its description from `schema.ts` (the Gemini assistants in the
 * BigQuery console read them), and the data agent "OWW Statistik" is
 * created or updated from `docs/statistics.md` (`stats-agent.ts`). A failing
 * agent sync only warns — it must never hold up a deploy.
 *
 * IAM (documented in docs/deployment-checklist.md, not automated here):
 * the functions runtime SA needs `roles/bigquery.dataEditor` on the dataset
 * and `roles/bigquery.jobUser` on the project.
 *
 * Usage:
 *   npx tsx scripts/deploy/setup-bigquery.ts --project oww-maco-staging
 *   npx tsx scripts/deploy/setup-bigquery.ts --project oww-maco --dataset stats
 *   … --skip-agent     leave the data agent alone
 */

import { config as loadEnv } from "dotenv";
import { readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
loadEnv({
  path: [path.join(__dirname, "..", ".env"), path.join(__dirname, "..", ".env.local")],
});

function flagValue(name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) {
    return argv[idx + 1];
  }
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq?.split("=", 2)[1];
}

const LOCATION = "europe-west6";

async function main() {
  const projectId = flagValue("project") ?? process.env.FIREBASE_PROJECT_ID;
  if (!projectId) {
    throw new Error("Pass --project <id> (or set FIREBASE_PROJECT_ID)");
  }
  const datasetId = flagValue("dataset") ?? "stats";

  const { BigQuery } = await import("@google-cloud/bigquery");
  const {
    STATS_TABLES,
    STATS_EXTRA_VIEWS,
    dedupViewQuery,
    viewName,
    rawTableDescription,
    withDescriptions,
  } = await import("../../functions/src/stats/schema.ts");
  type StatsField = (typeof STATS_TABLES)[number]["fields"][number];
  type BqTable = ReturnType<ReturnType<InstanceType<typeof BigQuery>["dataset"]>["table"]>;

  /**
   * Sets the table or view description and every column's description.
   * A table's columns are read from its metadata. A view's stored column
   * list is only what BigQuery derived when the view was created — columns
   * its table gained since are missing, and a patch can't add them — so for
   * a view the columns come from a dry run of `SELECT *`, and a view whose
   * stored list is stale is re-created (gone for a second, mid-deploy).
   */
  async function describe(
    table: BqTable,
    label: string,
    description: string,
    fields: StatsField[],
    isView = false,
  ) {
    const [metadata] = await table.getMetadata();
    const stored = metadata.schema?.fields ?? [];
    let live = stored;
    let current = table;
    if (isView) {
      const [job] = await bq.createQueryJob({
        query: `SELECT * FROM \`${projectId}.${datasetId}.${table.id}\``,
        dryRun: true,
        location: LOCATION,
      });
      // A dry run reports no descriptions: carry over the stored ones, so an
      // unchanged view compares equal and isn't patched on every deploy.
      const storedDescription = new Map(
        stored.map((f: { name: string; description?: string }) => [f.name, f.description]),
      );
      live = job.metadata.statistics.query.schema.fields.map(
        (f: { name: string; description?: string }) => ({
          ...f,
          description: storedDescription.get(f.name),
        }),
      );
    }
    const merged = withDescriptions(live, fields);
    const sameColumns =
      JSON.stringify(stored.map((f: { name: string }) => f.name)) ===
      JSON.stringify(live.map((f: { name: string }) => f.name));
    if (!merged.changed && sameColumns && metadata.description === description) return;
    if (!sameColumns) {
      await table.delete();
      [current] = await dataset.createTable(table.id!, { view: metadata.view });
      console.log(`${label}: re-created to pick up new columns.`);
    }
    await current.setMetadata({ description, schema: { fields: merged.fields } });
    console.log(`${label}: descriptions updated.`);
  }

  const bq = new BigQuery({ projectId });
  const dataset = bq.dataset(datasetId);

  const [datasetExists] = await dataset.exists();
  if (datasetExists) {
    console.log(`Dataset ${projectId}.${datasetId} exists.`);
  } else {
    await bq.createDataset(datasetId, { location: LOCATION });
    console.log(`Created dataset ${projectId}.${datasetId} in ${LOCATION}.`);
  }

  for (const def of STATS_TABLES) {
    const table = dataset.table(def.name);
    const [tableExists] = await table.exists();
    if (tableExists) {
      const [metadata] = await table.getMetadata();
      const existing = new Set(
        ((metadata.schema?.fields ?? []) as Array<{ name: string }>).map((f) => f.name),
      );
      const missing = def.fields.filter((f) => !existing.has(f.name));
      const notAddable = missing.filter((f) => f.mode === "REQUIRED");
      if (notAddable.length > 0) {
        throw new Error(
          `Table ${def.name}: cannot add REQUIRED column(s) ${notAddable.map((f) => f.name).join(", ")} ` +
            "to an existing table — make them NULLABLE or migrate by hand.",
        );
      }
      if (missing.length === 0) {
        console.log(`Table ${def.name} exists — schema up to date.`);
      } else {
        await table.setMetadata({
          schema: { fields: [...(metadata.schema?.fields ?? []), ...missing] },
        });
        console.log(
          `Table ${def.name}: added column(s) ${missing.map((f) => f.name).join(", ")}.`,
        );
      }
      await describe(table, `Table ${def.name}`, rawTableDescription(def), def.fields);
    } else {
      await dataset.createTable(def.name, {
        description: rawTableDescription(def),
        schema: { fields: def.fields },
        timePartitioning: { type: "DAY", field: def.partitionField },
        clustering: { fields: def.clusterFields },
      });
      console.log(`Created table ${def.name}.`);
    }

    const view = dataset.table(viewName(def.name));
    const query = dedupViewQuery(datasetId, def.name);
    const [viewExists] = await view.exists();
    if (viewExists) {
      await view.setMetadata({ view: { query, useLegacySql: false } });
      console.log(`Updated view ${viewName(def.name)}.`);
    } else {
      await dataset.createTable(viewName(def.name), {
        view: { query, useLegacySql: false },
      });
      console.log(`Created view ${viewName(def.name)}.`);
    }
    await describe(view, `View ${viewName(def.name)}`, def.description, def.fields, true);
  }

  // After the table loop: these views select from the dedup views above.
  for (const def of STATS_EXTRA_VIEWS) {
    const view = dataset.table(def.name);
    const query = def.query(datasetId);
    const [viewExists] = await view.exists();
    if (viewExists) {
      await view.setMetadata({
        description: def.description,
        view: { query, useLegacySql: false },
      });
      console.log(`Updated view ${def.name}.`);
    } else {
      await dataset.createTable(def.name, {
        description: def.description,
        view: { query, useLegacySql: false },
      });
      console.log(`Created view ${def.name}.`);
    }
    const source = STATS_TABLES.find((t) => t.name === def.fieldsFrom);
    if (!source) throw new Error(`View ${def.name}: unknown fieldsFrom ${def.fieldsFrom}`);
    await describe(view, `View ${def.name}`, def.description, source.fields, true);
  }

  // The data agent only on the real dataset: --dataset is for experiments.
  if (datasetId === "stats" && !argv.includes("--skip-agent")) {
    try {
      const { buildDataAgent, parseAnalystGuide, syncDataAgent, AGENT_ID } = await import(
        "./stats-agent.ts"
      );
      const guide = parseAnalystGuide(
        readFileSync(path.join(__dirname, "..", "..", "docs", "statistics.md"), "utf8"),
      );
      const agent = buildDataAgent({
        projectId,
        datasetId,
        guide,
        tables: STATS_TABLES,
        extraViews: STATS_EXTRA_VIEWS,
      });
      const outcome = await syncDataAgent((opts) => bq.authClient.request(opts), projectId, agent);
      console.log(`Data agent ${AGENT_ID} ${outcome} (${guide.examples.length} example queries).`);
    } catch (err) {
      const e = err as { message?: string; response?: { data?: unknown } };
      console.warn(
        `WARNING: data agent not synced — the dataset itself is up to date. ${e.message ?? err}`,
        e.response?.data ? JSON.stringify(e.response.data) : "",
      );
    }
  }

  console.log("Done. Analysts query only the *_v views.");
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
