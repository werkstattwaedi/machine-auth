// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `authCall` methods of the web app's pages that show real names (ADR-0055).
 * What they return never goes to Claude.
 */

import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import type { McpQueryPage } from "@oww/shared";
import {
  CAPABILITIES,
  pageError,
  requirePageAccount,
  requirePageCapability,
  type AccountAccess,
} from "../capabilities";
import { isDocId, isLive, mcpCollections } from "../entities";
import type { McpHandlers, McpQueryMethod } from "../types";
import { COLLECTIONS } from "./fields";
import { loadPersonQuery, preparePersonQuery, type PersonQuery } from "./person_query";
import { runQuery } from "./read";
import { describeQuery, resolveTexts, tableForPage, type AccessCheck } from "./render";
import { openSession, type QuerySession } from "./sessions";
import { resolveView, type StoredView } from "./views";

/** One answer for unknown, ended and somebody else's: it confirms nothing. */
function expired(): HttpsError {
  return pageError("not-found", "Dieser Link ist abgelaufen oder ungültig.", "expired");
}

function checkFor(access: AccountAccess): AccessCheck {
  return (capability, touched) => requirePageCapability(access, capability, touched);
}

async function queryPage(query: PersonQuery, access: AccountAccess): Promise<McpQueryPage> {
  const check = checkFor(access);
  const person = query.filledWith ?? undefined;
  const prepared = preparePersonQuery(query, query.session, person);
  check(prepared.spec.capability, prepared.touched);
  // The page also shows whom one can pick.
  check("people.read", [
    { collection: COLLECTIONS.people.collection, ids: person ? [person.id] : "any" },
  ]);

  const { codec, expiresAt } = query.session;
  const page = {
    queryId: query.id,
    title: query.title,
    description: await describeQuery(query.query, prepared, query.personField, codec, check),
    blank: { kind: "person", label: "Person" },
    expiresAtMs: expiresAt.toMillis(),
  } as const;
  if (!person) return { ...page, result: null };

  const result = await runQuery(prepared);
  const truncated = result.more || result.incomplete;
  const table = await tableForPage(prepared, result.docs, codec, check, { truncated });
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
    requirePageCapability(access, "people.read", [
      { collection: COLLECTIONS.people.collection, ids: [userId] },
    ]);
    const person = getFirestore().collection("users").doc(userId);
    if (!(await person.get()).exists) {
      throw new HttpsError("not-found", "Diese Person gibt es nicht.");
    }
    // Choosing again is allowed: a wrong pick is easy, and nothing but this
    // choice is stored. `update` fails if a disconnect deleted the query.
    await query.ref.update({ filledWith: person, filledAt: Timestamp.now() });
    return queryPage({ ...query, filledWith: person }, access);
  },

  async mcpGetView(request) {
    const access = await requirePageAccount(request);
    const viewId = request.data?.viewId;
    if (!isDocId(viewId)) throw expired();
    const data = (await mcpCollections().views.doc(viewId).get()).data();
    if (!data || !isLive(data)) throw expired();
    const session = await openSession(data.sessionRef as QuerySession["ref"]);
    if (!session) throw expired();

    const check = checkFor(access);
    if (session.ownerUid !== access.uid) {
      // Claude may have typed anything it read into the text, so the handles
      // alone don't say what somebody else needs to be allowed to see.
      for (const capability of CAPABILITIES) check(capability, []);
    }
    const view = await resolveView(JSON.parse(data.content) as StoredView, session, check);
    return {
      viewId,
      ...view,
      createdAtMs: data.created.toMillis(),
      expiresAtMs: session.expiresAt.toMillis(),
    };
  },
};
