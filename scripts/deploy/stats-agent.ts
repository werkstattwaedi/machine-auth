// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The BigQuery data agent "OWW Statistik": a Gemini assistant in the BigQuery
 * console that answers questions about the `stats` dataset (ADR-0039).
 *
 * Built from two sources so it can't drift from the data: the analyst guide
 * `docs/statistics.md` (its *Instructions* section becomes the agent's
 * instructions, every *Example queries* entry a verified query) and the
 * column descriptions in `functions/src/stats/schema.ts`. `setup-bigquery.ts`
 * creates or updates it on every deploy through the Conversational Analytics
 * API (`geminidataanalytics`).
 *
 * Who may chat with the agent is IAM on the agent, granted by hand — never
 * from this repo, which is public.
 */

import type { StatsTableDef, StatsViewDef } from "../../functions/src/stats/schema.ts";

export const AGENT_ID = "oww-statistik";
/** The API has no europe-west6 endpoint; global serves any dataset region. */
export const AGENT_LOCATION = "global";
const API_BASE = "https://geminidataanalytics.googleapis.com/v1beta";
/** A query the agent runs may scan at most this much (the dataset is tiny). */
const MAX_BILLED_BYTES = String(10 * 1024 * 1024 * 1024);

export interface ExampleQuery {
  question: string;
  sql: string;
}

export interface AnalystGuide {
  instructions: string;
  examples: ExampleQuery[];
}

/** The body of the `## <title>` section, without its heading. */
function section(markdown: string, title: string): string {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${title}`);
  if (start === -1) throw new Error(`docs/statistics.md has no "## ${title}" section`);
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n").trim();
}

/**
 * Reads the analyst guide: the *Instructions* section verbatim, and each
 * `### question` of *Example queries* with the one ```sql block under it.
 */
export function parseAnalystGuide(markdown: string): AnalystGuide {
  const instructions = section(markdown, "Instructions");
  const examples: ExampleQuery[] = [];
  const blocks = section(markdown, "Example queries").split(/^### /m).slice(1);
  for (const block of blocks) {
    const question = block.slice(0, block.indexOf("\n")).trim();
    const sql = /```sql\n([\s\S]*?)```/.exec(block)?.[1]?.trim();
    if (!question || !sql) {
      throw new Error(`docs/statistics.md: example "${question}" needs one \`\`\`sql block`);
    }
    examples.push({ question, sql });
  }
  if (!instructions) throw new Error("docs/statistics.md: the Instructions section is empty");
  if (examples.length === 0) throw new Error("docs/statistics.md: no example queries");
  return { instructions, examples };
}

/**
 * The guide writes tables as `stats.<view>` so the queries run as they are
 * in the console of either project; the agent gets them fully qualified.
 */
export function qualifySql(sql: string, projectId: string, datasetId: string): string {
  return sql.replace(/`stats\.([A-Za-z0-9_]+)`/g, `\`${projectId}.${datasetId}.$1\``);
}

/** The `stats.<name>` tables an SQL text names. */
export function referencedTables(sql: string): string[] {
  return [...sql.matchAll(/`stats\.([A-Za-z0-9_]+)`/g)].map((m) => m[1]);
}

/** The views analysts (and the agent) query: one per table, plus the extras. */
export function analystViews(
  tables: StatsTableDef[],
  extraViews: StatsViewDef[],
): Array<{ name: string; description: string; fields: StatsTableDef["fields"] }> {
  const byTable = new Map(tables.map((t) => [t.name, t]));
  return [
    ...tables.map((t) => ({ name: `${t.name}_v`, description: t.description, fields: t.fields })),
    ...extraViews.map((v) => {
      const source = byTable.get(v.fieldsFrom);
      if (!source) throw new Error(`View ${v.name}: unknown fieldsFrom table ${v.fieldsFrom}`);
      return { name: v.name, description: v.description, fields: source.fields };
    }),
  ];
}

/** The DataAgent resource (Conversational Analytics API, v1beta). */
export function buildDataAgent(input: {
  projectId: string;
  datasetId: string;
  guide: AnalystGuide;
  tables: StatsTableDef[];
  extraViews: StatsViewDef[];
}) {
  const { projectId, datasetId, guide } = input;
  const context = {
    systemInstruction: guide.instructions,
    datasourceReferences: {
      bq: {
        tableReferences: analystViews(input.tables, input.extraViews).map((view) => ({
          projectId,
          datasetId,
          tableId: view.name,
          schema: {
            description: view.description,
            fields: view.fields.map((f) => ({ name: f.name, description: f.description })),
          },
        })),
      },
    },
    exampleQueries: guide.examples.map((e) => ({
      naturalLanguageQuestion: e.question,
      sqlQuery: qualifySql(e.sql, projectId, datasetId),
    })),
    options: { datasource: { bigQueryMaxBilledBytes: MAX_BILLED_BYTES } },
  };
  return {
    displayName: "OWW Statistik",
    description:
      "Fragen zur Nutzung der Offenen Werkstatt Wädenswil: Besuche, Nutzungsarten, Werkstätten, Material, Maschinenzeit, Zahlungen und Mitglieder (pseudonymisiert). Gepflegt in machine-auth docs/statistics.md.",
    dataAnalyticsAgent: { stagingContext: context, publishedContext: context },
  };
}

/** A google-auth-library style authorized request (BigQuery's `authClient`). */
export type AuthorizedRequest = (opts: {
  url: string;
  method: "GET" | "POST" | "PATCH";
  data?: unknown;
}) => Promise<unknown>;

function httpStatus(err: unknown): number | undefined {
  const e = err as { status?: number; code?: number; response?: { status?: number } };
  return e?.response?.status ?? e?.status ?? (typeof e?.code === "number" ? e.code : undefined);
}

/** Creates the agent, or replaces its description and context. */
export async function syncDataAgent(
  request: AuthorizedRequest,
  projectId: string,
  agent: ReturnType<typeof buildDataAgent>,
): Promise<"created" | "updated"> {
  const parent = `${API_BASE}/projects/${projectId}/locations/${AGENT_LOCATION}/dataAgents`;
  const name = `${parent}/${AGENT_ID}`;
  try {
    await request({ url: name, method: "GET" });
  } catch (err) {
    if (httpStatus(err) !== 404) throw err;
    await request({ url: `${parent}?dataAgentId=${AGENT_ID}`, method: "POST", data: agent });
    return "created";
  }
  await request({
    url: `${name}?updateMask=displayName,description,dataAnalyticsAgent`,
    method: "PATCH",
    data: agent,
  });
  return "updated";
}
