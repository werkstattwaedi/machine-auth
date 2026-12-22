// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Query sessions (ADR-0055): the random key behind a set of handles. Without
 * the key a handle in an old transcript says nothing, so everything here is
 * about when the key stops working: after 7 days, or when the person
 * disconnects the app it was started from.
 */

import { randomBytes } from "crypto";
import {
  Timestamp,
  getFirestore,
  type CollectionReference,
  type DocumentReference,
  type Transaction,
} from "firebase-admin/firestore";
import { AccessRefusedError } from "../capabilities";
import {
  isDocId,
  isLive,
  mcpCollections,
  type McpGrantEntity,
  type McpQueryEntity,
  type McpSessionEntity,
  type McpViewEntity,
} from "../entities";
import type { McpPrincipal } from "../types";
import { HANDLE_KEY_BYTES, handleCodec, type HandleCodec } from "./handles";

export const SESSION_DAYS = 7;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;

export interface QuerySession {
  id: string;
  ref: DocumentReference<McpSessionEntity>;
  ownerUid: string;
  grantRef: DocumentReference<McpGrantEntity>;
  expiresAt: Timestamp;
  codec: HandleCodec;
}

/**
 * The key works until its time is up, checked here because the TTL policy
 * may be late, and until its grant is revoked: that mark is set first, so
 * it counts even if deleting the session failed. A grant that is gone was
 * not revoked but ran out after 30 days; a session outlives that.
 */
function usable(
  session: McpSessionEntity | undefined,
  grant: McpGrantEntity | undefined
): session is McpSessionEntity {
  return !!session && isLive(session) && !grant?.revokedAt;
}

async function read(
  ref: DocumentReference<McpSessionEntity>,
  get: <T>(ref: DocumentReference<T>) => Promise<T | undefined>
): Promise<McpSessionEntity | null> {
  const session = await get(ref);
  if (!session) return null;
  const grant = await get(session.grantRef as DocumentReference<McpGrantEntity>);
  return usable(session, grant) ? session : null;
}

const inTransaction =
  (tx: Transaction) =>
  async <T>(ref: DocumentReference<T>) =>
    (await tx.get(ref)).data();

async function toSession(
  ref: DocumentReference<McpSessionEntity>,
  data: McpSessionEntity
): Promise<QuerySession> {
  return {
    id: ref.id,
    ref,
    ownerUid: data.userId.id,
    grantRef: data.grantRef as DocumentReference<McpGrantEntity>,
    expiresAt: data.expiresAt,
    codec: await handleCodec(Buffer.from(data.key, "base64"), ref.id, data.userId.id),
  };
}

/** Null if there is no such session or it has ended. Checks no owner. */
export async function openSession(
  ref: DocumentReference<McpSessionEntity>
): Promise<QuerySession | null> {
  const data = await read(ref, async (r) => (await r.get()).data());
  return data && toSession(ref, data);
}

/** A session of this account, whichever of its connected apps started it. */
export async function openOwnSession(uid: string, id: unknown): Promise<QuerySession | null> {
  if (!isDocId(id)) return null;
  const session = await openSession(mcpCollections().sessions.doc(id));
  return session?.ownerUid === uid ? session : null;
}

export async function startSession(principal: McpPrincipal): Promise<QuerySession> {
  const db = getFirestore();
  const c = mcpCollections(db);
  const ref = c.sessions.doc();
  const grantRef = c.grants.doc(principal.grantId);
  const now = Date.now();
  const data: McpSessionEntity = {
    userId: db.collection("users").doc(principal.uid),
    grantRef,
    key: randomBytes(HANDLE_KEY_BYTES).toString("base64"),
    created: Timestamp.fromMillis(now),
    expiresAt: Timestamp.fromMillis(now + SESSION_MS),
  };
  await db.runTransaction(async (tx) => {
    // Read in the transaction: a disconnect that runs at the same moment
    // would otherwise miss this key.
    const grant = (await tx.get(grantRef)).data();
    if (!grant || grant.revokedAt || !isLive(grant) || grant.userId.id !== principal.uid) {
      throw new AccessRefusedError("account", "This connection has ended.");
    }
    tx.create(ref, data);
  });
  return toSession(ref, data);
}

type Belonging = "userId" | "grantRef" | "sessionRef" | "created" | "expiresAt";

/** Stores a query or a view that lives and dies with its session. */
export async function saveInSession<T extends McpQueryEntity | McpViewEntity>(
  collection: CollectionReference<T>,
  session: QuerySession,
  content: Omit<T, Belonging>
): Promise<string> {
  const db = getFirestore();
  const ref = collection.doc();
  await db.runTransaction(async (tx) => {
    if (!(await read(session.ref, inTransaction(tx)))) {
      throw new AccessRefusedError("account", "This query session has ended.");
    }
    tx.create(ref, {
      ...content,
      userId: db.collection("users").doc(session.ownerUid),
      grantRef: session.grantRef,
      sessionRef: session.ref,
      created: Timestamp.now(),
      expiresAt: session.expiresAt,
    } as unknown as T);
  });
  return ref.id;
}
