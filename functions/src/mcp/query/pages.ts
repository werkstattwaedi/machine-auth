// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Pages by Claude (ADR-0055): its HTML and the queries the page needs. The
 * rows are read when somebody opens the page and are never stored. The HTML is
 * only passed on, for the sandboxed frame of the web app; nothing here reads
 * more in it than what is encrypted.
 */

import * as logger from "firebase-functions/logger";
import { MCP_PAGE_LIMITS, type McpPage, type McpPageTable } from "@oww/shared";
import { isDocId, isLive, mcpCollections, type McpPageEntity } from "../entities";
import { ToolInputError } from "./errors";
import { MAX_ROWS, prepareQuery, runQuery, type PreparedQuery, type QuerySpec } from "./read";
import {
  currentLabels,
  describeQueries,
  openedIn,
  resolveTexts,
  tablesForPage,
  visible,
  type AccessCheck,
} from "./render";
import { openSession, saveInSession, type QuerySession } from "./sessions";

export interface PageInput {
  title: string;
  html: string;
  /** The name under which the page finds the rows, and the query for them. */
  data: Record<string, QuerySpec>;
}

/** Opening a page reads each record in its text once; keeps that bounded. */
const MAX_RECORDS = 1000;
/** Together with the HTML this has to fit into one Firestore document. */
const MAX_QUERY_CHARS = 100_000;

/**
 * Claude never sees the page, so what would only show there as an empty
 * column or a broken name has to come back as a mistake now.
 */
export function checkPage(
  input: PageInput,
  { codec }: Pick<QuerySession, "codec">
): { page: PageInput; prepared: PreparedQuery[] } {
  const page = { ...input, title: visible(input.title) };
  if (Buffer.byteLength(page.html) > MCP_PAGE_LIMITS.htmlBytes) {
    throw new ToolInputError(
      `The HTML is too large: at most ${MCP_PAGE_LIMITS.htmlBytes / 1024} KB. ` +
        "Let a script build the page from oww.data instead of writing it all out."
    );
  }
  const queries = Object.values(page.data);
  if (queries.length > MCP_PAGE_LIMITS.queries) {
    throw new ToolInputError(`A page can have at most ${MCP_PAGE_LIMITS.queries} queries.`);
  }
  if (JSON.stringify(page.data).length > MAX_QUERY_CHARS) {
    throw new ToolInputError("The queries are too long.");
  }

  const prepared = queries.map((query) => prepareQuery(query, codec));

  const opened = [...openedIn([page.html, page.title], codec).values()];
  if (opened.includes(null)) {
    throw new ToolInputError(
      "The page contains a handle that this session did not issue. Copy them unchanged, from " +
        "results of the same session. If it is no handle, rename it: nothing else on the page may " +
        "look like one."
    );
  }
  if (opened.filter((o) => o!.type === "record").length > MAX_RECORDS) {
    throw new ToolInputError(
      `The text of a page can name at most ${MAX_RECORDS} records. Let a query bring them.`
    );
  }
  return { page, prepared };
}

export async function savePage(page: PageInput, session: QuerySession): Promise<string> {
  return saveInSession(mcpCollections().pages, session, {
    title: page.title,
    html: page.html,
    queries: JSON.stringify(page.data),
    selection: null,
  });
}

export interface OpenPage {
  id: string;
  ref: FirebaseFirestore.DocumentReference<McpPageEntity>;
  data: McpPageEntity;
  session: QuerySession;
}

/** Null if there is no such page or its session has ended. Checks no owner. */
export async function openPage(id: unknown): Promise<OpenPage | null> {
  if (!isDocId(id)) return null;
  const ref = mcpCollections().pages.doc(id);
  const data = (await ref.get()).data();
  if (!data || !isLive(data)) return null;
  const session = await openSession(data.sessionRef as QuerySession["ref"]);
  return session && { id, ref, data, session };
}

/** A stored query can stop being valid when a deploy changes the fields. */
export class PageQueryError extends Error {
  constructor() {
    super("A stored page query is no longer valid");
    this.name = "PageQueryError";
  }
}

/**
 * What the viewer gets to see. If one query fails, so does the page: a page
 * without some of its numbers would pass for a complete one.
 */
export async function pageContent(
  { data: stored, session }: OpenPage,
  check: AccessCheck
): Promise<Pick<McpPage, "title" | "html" | "data" | "labels" | "sources" | "readAtMs">> {
  const { codec } = session;
  const { title, html } = stored;
  const byName = Object.entries(JSON.parse(stored.queries) as PageInput["data"]);
  let queries: PreparedQuery[];
  try {
    queries = byName.map(([, query]) => prepareQuery(query, codec));
  } catch (err) {
    if (!(err instanceof ToolInputError)) throw err;
    logger.warn("MCP page query no longer valid");
    throw new PageQueryError();
  }
  // Before the first read: rights decide about the page as a whole.
  for (const { spec, touched } of queries) check(spec.capability, touched);

  const nowMs = Date.now();
  const results = await Promise.all(queries.map((query) => runQuery(query, { nowMs })));
  const [tables, labels, [shownTitle], sources] = await Promise.all([
    tablesForPage(
      queries.map((query, i) => ({ query, docs: results[i].docs })),
      codec,
      check,
      nowMs
    ),
    // The title only for the check of what it hides.
    currentLabels([html, title], codec, check),
    resolveTexts([title], codec, check),
    describeQueries(
      queries.map((prepared, i) => ({ query: byName[i][1], prepared })),
      codec,
      check
    ),
  ]);

  const data = byName.map(([name], i): [string, McpPageTable] => {
    const { more, incomplete } = results[i];
    // Not at a limit Claude set itself: "the last 10 visits" are complete.
    const { limit } = byName[i][1];
    const chosen = limit !== undefined && limit < MAX_ROWS;
    return [name, { ...tables[i], truncated: (more && !chosen) || incomplete }];
  });
  return {
    title: shownTitle,
    html,
    data: Object.fromEntries(data),
    labels,
    sources,
    readAtMs: nowMs,
  };
}
