// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Firestore state of the MCP server (ADR-0055). All function-only: the rules
 * deny every client, and every document deletes itself through the TTL policy
 * on `expiresAt`. TTL deletion can lag a day, so whoever reads one of these
 * checks `expiresAt` (`isLive`).
 *
 * Tokens and codes are random values; only their SHA-256 (hex) is stored, as
 * the document id.
 */

import {
  getFirestore,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
  type Timestamp,
} from "firebase-admin/firestore";
import type { McpScope } from "@oww/shared";

/** `mcpAuthRequests/{requestId}`: a sign-in waiting for approval. */
export interface McpAuthRequestEntity {
  clientId: string;
  redirectUri: string;
  /** The client's own `state`, sent back unchanged. */
  state: string | null;
  /** PKCE, S256. */
  codeChallenge: string;
  scopes: McpScope[];
  /** `McpConfig.resource` / `.origin` when it was stored. */
  resource: string;
  issuer: string;
  created: Timestamp;
  /** Set by the one answer a request gets. */
  answeredAt: Timestamp | null;
  expiresAt: Timestamp;
}

/** `mcpAuthCodes/{sha256(code)}`: single use, exchanged within a minute. */
export interface McpAuthCodeEntity {
  userId: DocumentReference;
  grantRef: DocumentReference;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  /** A second use of a code revokes the grant it led to. */
  usedAt: Timestamp | null;
  expiresAt: Timestamp;
}

/** `mcpGrants/{grantId}`: one approval, listed as a connected app. */
export interface McpGrantEntity {
  userId: DocumentReference;
  clientId: string;
  redirectHost: string;
  scopes: McpScope[];
  resource: string;
  created: Timestamp;
  lastUsedAt: Timestamp | null;
  /**
   * Disconnected. Set before anything is deleted, so every token and session
   * of the grant is dead at once, even if the deletion is interrupted.
   */
  revokedAt: Timestamp | null;
  /**
   * Approval + 30 days; renewing a token does not move it. Until the app has
   * fetched its first token it is the code's minute, so an approval that
   * never became a connection is neither listed nor kept.
   */
  expiresAt: Timestamp;
}

/** `mcpTokens/{sha256(token)}`. Account, client and resource: the grant's. */
export interface McpTokenEntity {
  kind: "access" | "refresh";
  userId: DocumentReference;
  grantRef: DocumentReference;
  /** Refresh tokens rotate; using an old one again revokes the grant. */
  usedAt: Timestamp | null;
  /**
   * Set with `usedAt`: together with the raw token it gives the token that
   * replaced it (`successorOf`), for a client that lost our answer.
   */
  successorSalt?: string;
  expiresAt: Timestamp;
}

/** `mcpSessions/{sessionId}`: a query session and its key. */
export interface McpSessionEntity {
  userId: DocumentReference;
  /** Disconnecting the app deletes the session, and with it the key. */
  grantRef: DocumentReference;
  /** Random AES-SIV key, base64. Never logged, never returned. */
  key: string;
  created: Timestamp;
  /** Start + 7 days, but not past its grant. */
  expiresAt: Timestamp;
}

/** `mcpQueries/{queryId}`: a query whose blank the person fills in. */
export interface McpQueryEntity {
  userId: DocumentReference;
  grantRef: DocumentReference;
  sessionRef: DocumentReference;
  title: string;
  /** JSON: Firestore cannot nest arrays, and nothing queries into it. */
  definition: string;
  /** The person who was picked. The result itself is never stored. */
  filledWith: DocumentReference | null;
  filledAt: Timestamp | null;
  created: Timestamp;
  /** The session's. */
  expiresAt: Timestamp;
}

/** `mcpPages/{pageId}`: a page by Claude. The rows it shows are never stored. */
export interface McpPageEntity {
  userId: DocumentReference;
  grantRef: DocumentReference;
  sessionRef: DocumentReference;
  title: string;
  /**
   * As Claude wrote it, encrypted values included; only the web app's
   * sandboxed frame may render it.
   */
  html: string;
  /** Name → query as JSON, as for `McpQueryEntity.definition`. */
  queries: string;
  /** The handles the person sent last; null until then. */
  selection: string[] | null;
  created: Timestamp;
  /** The session's. */
  expiresAt: Timestamp;
}

/** One write of an applied change, as undo needs it (change/draft.ts). */
export interface McpStoredWrite {
  ref: DocumentReference;
  kind: "create" | "update" | "delete";
  /** `before` / `after` are missing where the field is. */
  fields: { path: string[]; before?: unknown; after?: unknown }[];
}

export interface McpAppliedOperation {
  /** Its place in the proposal; unticked ones are missing. */
  index: number;
  op: string;
  /** German, e.g. «Gruss ändern». */
  label: string;
  /** Sentences; Firestore cannot nest arrays directly. */
  effects: { parts: (string | DocumentReference)[] }[];
  /** What went wrong after it was stored, such as a mail that isn't out. */
  failure?: { parts: (string | DocumentReference)[] };
  writes: McpStoredWrite[];
}

/** `mcpChanges/{changeId}`: what Claude proposes, and what became of it (ADR-0057). */
export interface McpChangeEntity {
  /** Who had it prepared. */
  userId: DocumentReference;
  /** Null once applied: undo must outlive the connection. */
  grantRef: DocumentReference | null;
  sessionRef: DocumentReference;
  title: string;
  /** Everyone it is about. An erasure deletes the change. */
  subjects: DocumentReference[];
  status: "proposed" | "applied" | "undone";
  /** JSON of the checked operations, with real references; null once applied. */
  operations: string | null;
  /** The id of the record each operation may create. */
  newIds: string[];
  applied: McpAppliedOperation[] | null;
  appliedBy: DocumentReference | null;
  appliedAt: Timestamp | null;
  undoneBy: DocumentReference | null;
  undoneAt: Timestamp | null;
  created: Timestamp;
  /** The session's; once applied, 30 days later. */
  expiresAt: Timestamp;
}

export interface McpCollections {
  authRequests: CollectionReference<McpAuthRequestEntity>;
  authCodes: CollectionReference<McpAuthCodeEntity>;
  grants: CollectionReference<McpGrantEntity>;
  tokens: CollectionReference<McpTokenEntity>;
  sessions: CollectionReference<McpSessionEntity>;
  queries: CollectionReference<McpQueryEntity>;
  pages: CollectionReference<McpPageEntity>;
  changes: CollectionReference<McpChangeEntity>;
}

export function mcpCollections(db: Firestore = getFirestore()): McpCollections {
  return {
    authRequests: db.collection("mcpAuthRequests"),
    authCodes: db.collection("mcpAuthCodes"),
    grants: db.collection("mcpGrants"),
    tokens: db.collection("mcpTokens"),
    sessions: db.collection("mcpSessions"),
    queries: db.collection("mcpQueries"),
    pages: db.collection("mcpPages"),
    changes: db.collection("mcpChanges"),
  } as McpCollections;
}

/** One of our own random ids, and so safe to put into a path. */
export function isDocId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{8,64}$/.test(value);
}

/** Not past its `expiresAt`, whether or not the TTL policy got to it yet. */
export function isLive(doc: { expiresAt: Timestamp }, nowMs = Date.now()): boolean {
  return doc.expiresAt.toMillis() > nowMs;
}
