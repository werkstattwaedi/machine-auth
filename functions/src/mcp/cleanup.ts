// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Removes MCP state before its TTL: when a person disconnects an app, when
 * the OAuth part revokes a grant, and when an account is erased (ADR-0038).
 */

import {
  FieldPath,
  Timestamp,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
} from "firebase-admin/firestore";
import { mcpCollections, type McpGrantEntity } from "./entities";

const BATCH_LIMIT = 400;

async function refsWhere(
  collections: CollectionReference<never>[],
  field: string,
  value: DocumentReference
): Promise<DocumentReference[]> {
  const snaps = await Promise.all(
    // Refs only: what is deleted here holds keys and hashes nobody reads.
    collections.map((c) => c.where(field, "==", value).select(FieldPath.documentId()).get())
  );
  return snaps.flatMap((snap) => snap.docs.map((doc) => doc.ref));
}

/**
 * Ends a grant. Marks it first: tokens and sessions check that mark, so
 * access stops here even if the deletion below is interrupted, and the app
 * stays in the list to disconnect again.
 */
export async function revokeGrant(
  db: Firestore,
  grantRef: DocumentReference<McpGrantEntity>
): Promise<void> {
  const grant = await grantRef.get();
  if (!grant.exists) return;
  if (!grant.data()?.revokedAt) await grantRef.update({ revokedAt: Timestamp.now() });

  const c = mcpCollections(db);
  const refs = await refsWhere(
    [
      c.sessions,
      c.tokens,
      c.authCodes,
      c.queries,
      c.pages,
      c.changes,
    ] as CollectionReference<never>[],
    "grantRef",
    grantRef
  );
  for (let i = 0; i < refs.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + BATCH_LIMIT)) batch.delete(ref);
    await batch.commit();
  }
  await grantRef.delete();
}

/**
 * Every MCP document that belongs to an account, and the queries of other
 * people in which it was picked, and changes about it, with their undo. For the erasure engine. Auth requests name
 * nobody and are gone within minutes.
 */
export async function mcpDocsOfUser(
  db: Firestore,
  userRef: DocumentReference
): Promise<DocumentReference[]> {
  const c = mcpCollections(db);
  const own = await refsWhere(
    [
      c.grants,
      c.sessions,
      c.tokens,
      c.authCodes,
      c.queries,
      c.pages,
      c.changes,
    ] as CollectionReference<never>[],
    "userId",
    userRef
  );
  const picked = await refsWhere(
    [c.queries] as unknown as CollectionReference<never>[],
    "filledWith",
    userRef
  );
  const about = await c.changes
    .where("subjects", "array-contains", userRef)
    .select(FieldPath.documentId())
    .get();
  // An admin who picked themselves is in both lists.
  return [
    ...new Map(
      [...own, ...picked, ...about.docs.map((d) => d.ref)].map((ref) => [ref.path, ref])
    ).values(),
  ];
}
