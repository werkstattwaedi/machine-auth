// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A query with one blank: the person it is about (ADR-0055). Claude writes
 * it, the person fills in the blank on our page, and both sides run the same
 * stored query. Only the choice is stored, never the result.
 */

import { getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { isDocId, isLive, mcpCollections, type McpQueryEntity } from "../entities";
import { prepareQuery, type PreparedQuery, type QuerySpec } from "./read";
import { openSession, saveInSession, type QuerySession } from "./sessions";

interface Definition {
  /** Its ids are handles of the session. */
  query: QuerySpec;
  personField: string;
}

export interface PersonQuery extends Definition {
  id: string;
  ref: DocumentReference<McpQueryEntity>;
  title: string;
  session: QuerySession;
  filledWith: DocumentReference | null;
}

/** Checks a query with a blank before anybody has been chosen. */
export function preparePersonQuery(
  { query, personField }: Definition,
  session: QuerySession,
  person: DocumentReference = getFirestore().doc("users/nobody")
): PreparedQuery {
  return prepareQuery(query, session.codec, { field: personField, person });
}

export async function savePersonQuery(
  title: string,
  definition: Definition,
  session: QuerySession
): Promise<string> {
  return saveInSession(mcpCollections().queries, session, {
    title,
    definition: JSON.stringify(definition),
    filledWith: null,
    filledAt: null,
  });
}

/** Null for anyone but the account that started it, and once it has ended. */
export async function loadPersonQuery(id: unknown, uid: string): Promise<PersonQuery | null> {
  if (!isDocId(id)) return null;
  const ref = mcpCollections().queries.doc(id);
  const data = (await ref.get()).data();
  if (!data || !isLive(data) || data.userId.id !== uid) return null;
  const session = await openSession(data.sessionRef as QuerySession["ref"]);
  if (!session || session.ownerUid !== uid) return null;
  return {
    id,
    ref,
    title: data.title,
    session,
    filledWith: data.filledWith,
    ...(JSON.parse(data.definition) as Definition),
  };
}
