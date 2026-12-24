// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `authCall` methods of the web app's pages that show real names (ADR-0055).
 * What they return never goes to Claude.
 */

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { MCP_PAGE_LIMITS, type McpQueryPage } from "@oww/shared";
import {
  READ_CAPABILITIES,
  pageError,
  requirePageAccount,
  requirePageCapability,
  type AccountAccess,
} from "../capabilities";
import type { McpHandlers, McpQueryMethod } from "../types";
import { ToolInputError } from "./errors";
import { PageQueryError, openPage, pageContent } from "./pages";
import { loadPersonQuery, preparePersonQuery, type PersonQuery } from "./person_query";
import { runQuery } from "./read";
import { describeQueries, resolveTexts, tableForPage, type AccessCheck } from "./render";

/** One answer for unknown, ended and somebody else's: it confirms nothing. */
function expired(): HttpsError {
  return pageError("not-found", "Dieser Link ist abgelaufen oder ungültig.", "expired");
}

/** A deploy has changed the fields since. */
function outdated(what: string): HttpsError {
  return new HttpsError(
    "failed-precondition",
    `Diese ${what} passt nicht mehr zu den Daten. Lass Claude sie neu erstellen.`
  );
}

function checkFor(access: AccountAccess): AccessCheck {
  return (capability, touched) => requirePageCapability(access, capability, touched);
}

async function queryPage(query: PersonQuery, access: AccountAccess): Promise<McpQueryPage> {
  const check = checkFor(access);
  const person = query.filledWith ?? undefined;
  let prepared;
  try {
    prepared = preparePersonQuery(query, query.session, person);
  } catch (err) {
    throw err instanceof ToolInputError ? outdated("Abfrage") : err;
  }
  check(prepared.spec.capability, prepared.touched);
  // The page also shows whom one can pick.
  check("people.read", [{ collection: "users", ids: person ? [person.id] : "any" }]);

  const { codec, expiresAt } = query.session;
  const [description] = await describeQueries(
    [{ query: query.query, prepared, blankField: query.personField }],
    codec,
    check
  );
  const page = {
    queryId: query.id,
    title: query.title,
    description,
    blank: { kind: "person", label: "Person" },
    expiresAtMs: expiresAt.toMillis(),
  } as const;
  if (!person) return { ...page, result: null };

  const result = await runQuery(prepared);
  const truncated = result.more || result.incomplete;
  const table = await tableForPage(prepared, result.docs, codec, check, {
    truncated,
  });
  const [name] = await resolveTexts([codec.record(person.path)!], codec, check);
  const email = (await person.get()).get("email");
  return {
    ...page,
    result: {
      filledWith: name[0].text,
      filledWithEmail: typeof email === "string" ? email : null,
      table,
    },
  };
}

export const mcpQueryHandlers: McpHandlers<McpQueryMethod> = {
  async mcpGetQuery(request) {
    const access = await requirePageAccount(request);
    const query = await loadPersonQuery(request.data?.queryId, access.uid);
    if (!query) throw expired();
    return queryPage(query, access);
  },

  async mcpFillQuery(request) {
    const access = await requirePageAccount(request);
    const { queryId, userId } = request.data ?? {};
    const query = await loadPersonQuery(queryId, access.uid);
    if (!query) throw expired();
    if (typeof userId !== "string" || !/^[^/]{1,128}$/.test(userId) || /^\.\.?$/.test(userId)) {
      throw new HttpsError("invalid-argument", "Diese Person gibt es nicht.");
    }
    requirePageCapability(access, "people.read", [{ collection: "users", ids: [userId] }]);
    const person = getFirestore().collection("users").doc(userId);
    if (!(await person.get()).exists) {
      throw new HttpsError("not-found", "Diese Person gibt es nicht.");
    }
    // Choosing again is allowed: a wrong pick is easy, and nothing but this
    // choice is stored. `update` fails if a disconnect deleted the query.
    await query.ref.update({ filledWith: person, filledAt: Timestamp.now() });
    return queryPage({ ...query, filledWith: person }, access);
  },

  async mcpGetPage(request) {
    const access = await requirePageAccount(request);
    const page = await openPage(request.data?.pageId);
    if (!page) throw expired();

    const check = checkFor(access);
    const own = page.session.ownerUid === access.uid;
    if (!own) {
      // Claude may have typed anything it read into the page, so the queries
      // alone don't say what somebody else needs to be allowed to see.
      for (const capability of READ_CAPABILITIES) check(capability, []);
    }
    let content;
    try {
      content = await pageContent(page, check);
    } catch (err) {
      throw err instanceof PageQueryError ? outdated("Seite") : err;
    }
    return {
      pageId: page.id,
      ...content,
      canSelect: own,
      createdAtMs: page.data.created.toMillis(),
      expiresAtMs: page.session.expiresAt.toMillis(),
    };
  },

  async mcpSendSelection(request) {
    const access = await requirePageAccount(request);
    const page = await openPage(request.data?.pageId);
    if (!page) throw expired();
    if (page.session.ownerUid !== access.uid) {
      throw new HttpsError(
        "permission-denied",
        "Eine Auswahl kann nur senden, wer die Seite mit Claude erstellt hat."
      );
    }
    // Claude reads this: only handles the session itself issued may be stored,
    // which rules out any text of the page.
    const handles: unknown = request.data.handles;
    if (
      !Array.isArray(handles) ||
      handles.length > MCP_PAGE_LIMITS.selection ||
      !handles.every((h) => typeof h === "string" && page.session.codec.open(h)?.type === "record")
    ) {
      throw new HttpsError("invalid-argument", "Diese Auswahl ist ungültig.");
    }
    // Sorted, because an order chosen by the page's script could spell a name.
    await page.ref.update({
      selection: [...new Set(handles as string[])].sort(),
    });
    return { ok: true };
  },
};
