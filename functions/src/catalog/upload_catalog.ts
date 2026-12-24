// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Finished article data from a CSV file (ADR-0057). Does what Claude's
 * `replace_catalog` does, one per workshop in the file, so both show and check
 * the same. A workshop that isn't in the file stays as it is.
 */

import { randomUUID } from "crypto";
import * as logger from "firebase-functions/logger";
import { getFirestore } from "firebase-admin/firestore";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import {
  freeCodeFor,
  parseCatalogCsv,
  type CatalogCsv,
  type CatalogDataProblem,
  type CatalogUpload,
} from "@oww/shared";
import { codeOwner } from "../mcp/change/catalog";
import { OPERATIONS } from "../mcp/change/operations";
import { itemsForPage } from "../mcp/change/render";
import { runBatch, type BatchResult, type PlannedOperation } from "../mcp/change/run";
import { shapeOf } from "../mcp/change/schema";
import { requireAdmin } from "./import_catalog";

const MAX_CSV_CHARS = 2_000_000;
const OPERATION = "replace_catalog";

/** Adds a free code to what lacks one, each a different one. */
async function withFreeCodes(
  problems: readonly CatalogDataProblem[],
  { workshops }: CatalogCsv
): Promise<CatalogDataProblem[]> {
  if (!problems.some(({ codeFor }) => codeFor)) return [...problems];
  const { docs } = await getFirestore()
    .collection("catalog")
    .select("code", "workshops", "type", "category")
    .get();
  const articles = [
    ...docs.map((doc) => codeOwner(doc.data())),
    ...workshops.flatMap(({ workshop, items }) =>
      items.map(({ code, category }) => codeOwner({ code, category, workshops: [workshop] }))
    ),
  ];
  return problems.map((problem) => {
    const { codeFor, line, message } = problem;
    if (!codeFor) return problem;
    const free = freeCodeFor(codeFor, articles);
    if (!free) return problem;
    articles.push({ code: free, workshops: [codeFor.workshop], category: codeFor.category });
    return { line, message: `${message} Frei ist ${free}.` };
  });
}

/** What the operation wouldn't take, such as a name too long for the label. */
function operationsFor({ workshops }: CatalogCsv): {
  operations: PlannedOperation[];
  problems: CatalogDataProblem[];
} {
  const operations: PlannedOperation[] = [];
  const problems: CatalogDataProblem[] = [];
  const operation = OPERATIONS[OPERATION];
  for (const { workshop, items, lines } of workshops) {
    const movedFrom = workshops.map((other) => other.workshop).filter((id) => id !== workshop);
    const parsed = operation.input.safeParse({ where: { workshop }, movedFrom, items });
    if (parsed.success) {
      operations.push({
        op: OPERATION,
        shape: shapeOf(operation),
        input: parsed.data as Record<string, unknown>,
      });
      continue;
    }
    for (const { path } of parsed.error.issues) {
      const [, at, ...field] = path;
      if (typeof at !== "number") {
        problems.push({ line: lines[0], message: "Zu viele Artikel für eine Werkstatt." });
        continue;
      }
      let value: unknown = items[at];
      for (const key of field) value = (value as Record<PropertyKey, unknown> | undefined)?.[key];
      const shown = typeof value === "object" ? "" : `: «${String(value).slice(0, 100)}»`;
      problems.push({
        line: lines[at],
        message: `${items[at].code}: Zu lang oder ungültig${shown}.`,
      });
    }
  }
  return { operations, problems };
}

async function upload(
  request: CallableRequest<unknown>,
  /** Of what was shown; without it nothing is written. */
  fingerprint?: string
): Promise<CatalogUpload> {
  const uid = requireAdmin(request);
  const { csv } = (request.data ?? {}) as { csv?: unknown };
  if (typeof csv !== "string" || csv.length > MAX_CSV_CHARS) {
    throw new HttpsError("invalid-argument", "csv is required");
  }
  const parsed = parseCatalogCsv(csv);
  let { problems } = parsed;
  const { operations, problems: more } =
    problems.length === 0 ? operationsFor(parsed) : { operations: [], problems: [] };
  problems = [...problems, ...more];
  if (problems.length > 0) {
    return {
      problems: await withFreeCodes(problems, parsed),
      items: [],
      refusals: [],
      applicable: false,
      fingerprint: null,
    };
  }

  // New records have the ids of the preview, which carries this back and forth.
  // It isn't taken from the file: the same one may be uploaded again.
  const [seed, shown] = fingerprint?.split(":") ?? [randomUUID()];
  const newIds = operations.map((_, i) => `${seed}/${i}`);
  const { batch, applied } = await getFirestore().runTransaction(
    async (tx): Promise<{ batch: BatchResult; applied: boolean }> => {
      const batch = await runBatch(tx, operations, newIds, uid);
      const applied = batch.applicable && batch.fingerprint === shown;
      if (applied) batch.commit();
      return { batch, applied };
    }
  );
  if (applied) {
    logger.info("Catalog upload applied", {
      uid,
      written: batch.items.reduce((sum, { writes }) => sum + writes.length, 0),
    });
  }
  const { items, problems: refusals } = await itemsForPage(
    batch.items,
    batch.problems,
    // `requireAdmin` has said that they may see it all.
    () => undefined
  );
  return {
    problems: [],
    items,
    refusals,
    applicable: batch.applicable && !applied,
    fingerprint: `${seed}:${batch.fingerprint}`,
    ...(applied ? { applied: true } : {}),
  };
}

export const previewCatalogUploadHandler = (
  request: CallableRequest<unknown>
): Promise<CatalogUpload> => upload(request);

/** Shows it anew instead if the catalog has changed since. */
export async function applyCatalogUploadHandler(
  request: CallableRequest<unknown>
): Promise<CatalogUpload> {
  const { fingerprint } = (request.data ?? {}) as { fingerprint?: unknown };
  if (typeof fingerprint !== "string") {
    throw new HttpsError("invalid-argument", "fingerprint is required");
  }
  return upload(request, fingerprint);
}
