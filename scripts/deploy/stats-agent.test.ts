// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  STATS_EXTRA_VIEWS,
  STATS_TABLES,
  rawTableDescription,
  withDescriptions,
} from "../../functions/src/stats/schema.ts";
import {
  analystViews,
  buildDataAgent,
  parseAnalystGuide,
  qualifySql,
  referencedTables,
  syncDataAgent,
} from "./stats-agent.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const guideText = readFileSync(path.join(root, "docs", "statistics.md"), "utf8");

test("every stats table and column is described for analysts", () => {
  for (const table of STATS_TABLES) {
    assert.ok(table.description.trim(), `${table.name} has no description`);
    for (const field of table.fields) {
      assert.ok(field.description?.trim(), `${table.name}.${field.name} has no description`);
      // BigQuery's limit on a column description.
      assert.ok(field.description.length <= 1024, `${table.name}.${field.name}: description too long`);
    }
    assert.ok(rawTableDescription(table).length <= 16384);
  }
  for (const view of STATS_EXTRA_VIEWS) assert.ok(view.description.trim(), view.name);
});

test("the analyst guide parses into instructions and example queries", () => {
  const guide = parseAnalystGuide(guideText);
  assert.match(guide.instructions, /person_usage_types/);
  assert.ok(!guide.instructions.includes("## "), "instructions stop at the next section");
  assert.ok(guide.examples.length >= 5);
  for (const e of guide.examples) {
    assert.ok(e.question.endsWith("?"), `"${e.question}" should be a question`);
    assert.match(e.sql, /^SELECT/);
  }
});

test("example queries name only the analyst views", () => {
  const views = new Set(analystViews(STATS_TABLES, STATS_EXTRA_VIEWS).map((v) => v.name));
  for (const e of parseAnalystGuide(guideText).examples) {
    const tables = referencedTables(e.sql);
    assert.ok(tables.length > 0, `"${e.question}" names no stats view`);
    for (const t of tables) assert.ok(views.has(t), `"${e.question}" queries ${t}, not an analyst view`);
  }
});

test("a guide without examples is refused", () => {
  assert.throws(() => parseAnalystGuide("## Instructions\n\nx\n\n## Example queries\n\n"), /no example/);
  assert.throws(
    () => parseAnalystGuide("## Instructions\n\nx\n\n## Example queries\n\n### Q?\n\nno sql\n"),
    /needs one/,
  );
});

test("qualifySql points the dataset at the project", () => {
  assert.equal(
    qualifySql("FROM `stats.visits_v` JOIN `stats.catalog_latest_v`", "oww-maco", "stats"),
    "FROM `oww-maco.stats.visits_v` JOIN `oww-maco.stats.catalog_latest_v`",
  );
});

test("withDescriptions sets descriptions and keeps everything else", () => {
  const live = [
    { name: "a", type: "STRING", mode: "REPEATED" },
    { name: "b", type: "INT64", description: "same" },
    { name: "row_rank", type: "INT64" },
  ];
  const { fields, changed } = withDescriptions(live, [
    { name: "a", type: "STRING", description: "new" },
    { name: "b", type: "INT64", description: "same" },
  ]);
  assert.equal(changed, true);
  assert.deepEqual(fields, [
    { name: "a", type: "STRING", mode: "REPEATED", description: "new" },
    { name: "b", type: "INT64", description: "same" },
    { name: "row_rank", type: "INT64" },
  ]);
  assert.equal(withDescriptions(fields, [{ name: "a", type: "STRING", description: "new" }]).changed, false);
});

test("the agent covers every analyst view with its column descriptions", () => {
  const agent = buildDataAgent({
    projectId: "p",
    datasetId: "stats",
    guide: parseAnalystGuide(guideText),
    tables: STATS_TABLES,
    extraViews: STATS_EXTRA_VIEWS,
  });
  const context = agent.dataAnalyticsAgent.publishedContext;
  const refs = context.datasourceReferences.bq.tableReferences;
  assert.deepEqual(
    refs.map((r) => r.tableId),
    analystViews(STATS_TABLES, STATS_EXTRA_VIEWS).map((v) => v.name),
  );
  const visits = refs.find((r) => r.tableId === "visits_v");
  assert.match(
    visits!.schema.fields.find((f) => f.name === "person_usage_types")!.description,
    /hangenmoos/,
  );
  assert.ok(context.exampleQueries.every((q) => q.sqlQuery.includes("`p.stats.")));
  assert.ok(agent.description.length <= 1024);
});

test("syncDataAgent creates a missing agent and patches an existing one", async () => {
  const agent = buildDataAgent({
    projectId: "p",
    datasetId: "stats",
    guide: parseAnalystGuide(guideText),
    tables: STATS_TABLES,
    extraViews: STATS_EXTRA_VIEWS,
  });
  const calls: string[] = [];
  const missing = async (o: { url: string; method: string }) => {
    calls.push(`${o.method} ${o.url}`);
    if (o.method === "GET") throw Object.assign(new Error("nf"), { response: { status: 404 } });
    return {};
  };
  assert.equal(await syncDataAgent(missing, "p", agent), "created");
  assert.match(calls[1], /^POST .*\/projects\/p\/locations\/global\/dataAgents\?dataAgentId=oww-statistik$/);

  calls.length = 0;
  const present = async (o: { url: string; method: string }) => {
    calls.push(`${o.method} ${o.url}`);
    return {};
  };
  assert.equal(await syncDataAgent(present, "p", agent), "updated");
  assert.match(calls[1], /^PATCH .*dataAgents\/oww-statistik\?updateMask=/);

  const denied = async () => {
    throw Object.assign(new Error("denied"), { response: { status: 403 } });
  };
  await assert.rejects(syncDataAgent(denied, "p", agent), /denied/);
});
