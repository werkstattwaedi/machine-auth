// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * `authCall` methods of the approval page and the connected-apps list
 * (ADR-0055).
 */

import {
  getFirestore,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { HttpsError } from "firebase-functions/v2/https";
import { MCP_PAGE_PATHS } from "@oww/shared";
import { isEmulator } from "../../auth/login-code/helpers";
import { sendTemplate } from "../../util/resend_template";
import { formatWorkshopDateTime } from "../../util/workshop_timezone";
import { pageError, requirePageAccount } from "../capabilities";
import { revokeGrant } from "../cleanup";
import { mcpClient, type McpClient } from "../clients";
import { mcpConfig, type McpConfig } from "../config";
import { isDocId, isLive, mcpCollections, type McpAuthRequestEntity } from "../entities";
import type { McpHandlers, McpOauthMethod } from "../types";
import { requireRecentGoogleSignIn } from "./google_sign_in";
import { redirectBack } from "./redirect";
import { CODE_TTL_MS, randomToken, tokenHash } from "./tokens";

/** The code lives a minute; the mail must not use that up. */
const MAIL_TIMEOUT_MS = 5000;

function requireConfig(): McpConfig {
  const config = mcpConfig();
  if (!config) {
    throw new HttpsError("failed-precondition", "Der Claude-Zugang ist nicht eingerichtet.");
  }
  return config;
}

const requestExpired = () =>
  pageError(
    "not-found",
    "Diese Anfrage ist abgelaufen oder schon beantwortet. Starte sie in Claude nochmals.",
    "expired"
  );

function requestRefOf(requestId: unknown): DocumentReference<McpAuthRequestEntity> {
  if (!isDocId(requestId)) throw requestExpired();
  return mcpCollections().authRequests.doc(requestId);
}

/** A request that still waits for its answer, made to this environment. */
function openRequest(
  snap: DocumentSnapshot<McpAuthRequestEntity>,
  config: McpConfig
): { request: McpAuthRequestEntity; client: McpClient } {
  const request = snap.data();
  const client = mcpClient(request?.clientId);
  if (
    !request ||
    !client ||
    request.answeredAt ||
    !isLive(request) ||
    request.resource !== config.resource ||
    request.issuer !== config.origin
  ) {
    throw requestExpired();
  }
  return { request, client };
}

async function sendConnectedMail(
  to: string,
  client: McpClient,
  redirectHost: string,
  at: Date,
  config: McpConfig
): Promise<void> {
  if (isEmulator()) {
    logger.info("[mcp-connected] EMULATOR mail", { client: client.name, redirectHost });
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      sendTemplate({
        to,
        mail: "mcp-connected",
        dims: {},
        variables: {
          CLIENT_NAME: client.name,
          REDIRECT_HOST: redirectHost,
          CONNECTED_AT: formatWorkshopDateTime(at, "d. MMMM yyyy, HH:mm"),
          CONNECTIONS_LINK: `${config.adminOrigin}${MCP_PAGE_PATHS.connections}`,
        },
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), MAIL_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    // The approval stands. It is a safeguard that went missing, so it is our
    // error; the name only, as a message may hold the address.
    logger.error("MCP approval mail failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
  } finally {
    clearTimeout(timer);
  }
}

export const mcpOauthHandlers: McpHandlers<McpOauthMethod> = {
  mcpGetAuthRequest: async (call) => {
    await requirePageAccount(call);
    const config = requireConfig();
    const requestRef = requestRefOf(call.data?.requestId);
    const { request, client } = openRequest(await requestRef.get(), config);
    return {
      requestId: requestRef.id,
      clientName: client.name,
      redirectHost: new URL(request.redirectUri).host,
      redirectIsLocal: client.loopback,
      scopes: request.scopes,
      resource: request.resource,
      expiresAtMs: request.expiresAt.toMillis(),
    };
  },

  mcpApproveAuthRequest: async (call) => {
    const { uid } = await requirePageAccount(call);
    const config = requireConfig();
    const email = await requireRecentGoogleSignIn(call);
    const requestRef = requestRefOf(call.data?.requestId);

    const db = getFirestore();
    const c = mcpCollections(db);
    const code = randomToken();
    const { request, client, redirectHost, now } = await db.runTransaction(async (tx) => {
      const open = openRequest(await tx.get(requestRef), config);
      const now = Timestamp.now();
      const codeEnd = Timestamp.fromMillis(now.toMillis() + CODE_TTL_MS);
      const userId = db.collection("users").doc(uid);
      const grantRef = c.grants.doc();
      const { clientId, redirectUri, codeChallenge, scopes, resource } = open.request;
      const redirectHost = new URL(redirectUri).host;
      tx.update(requestRef, { answeredAt: now });
      tx.create(grantRef, {
        userId,
        clientId,
        redirectHost,
        scopes,
        resource,
        created: now,
        lastUsedAt: null,
        revokedAt: null,
        // 30 days once the code is exchanged (see McpGrantEntity).
        expiresAt: codeEnd,
      });
      tx.create(c.authCodes.doc(tokenHash(code)), {
        userId,
        grantRef,
        clientId,
        redirectUri,
        codeChallenge,
        usedAt: null,
        expiresAt: codeEnd,
      });
      return { ...open, redirectHost, now };
    });

    await sendConnectedMail(email, client, redirectHost, now.toDate(), config);
    return { redirectUrl: redirectBack(request.redirectUri, { code }, request.state, request.issuer) };
  },

  mcpDenyAuthRequest: async (call) => {
    await requirePageAccount(call);
    const config = requireConfig();
    const db = getFirestore();
    const requestRef = requestRefOf(call.data?.requestId);
    const request = await db.runTransaction(async (tx) => {
      const open = openRequest(await tx.get(requestRef), config);
      tx.update(requestRef, { answeredAt: Timestamp.now() });
      return open.request;
    });
    return {
      redirectUrl: redirectBack(
        request.redirectUri,
        { error: "access_denied" },
        request.state,
        request.issuer
      ),
    };
  },

  // Both also work while the server is switched off: what is connected can
  // always be seen and disconnected.
  mcpListConnections: async (call) => {
    const { uid } = await requirePageAccount(call);
    const db = getFirestore();
    const snap = await mcpCollections(db)
      .grants.where("userId", "==", db.collection("users").doc(uid))
      .get();
    const connections = snap.docs
      .map((doc) => ({ grantId: doc.id, grant: doc.data() }))
      .filter(({ grant }) => isLive(grant))
      .sort((a, b) => b.grant.created.toMillis() - a.grant.created.toMillis())
      .map(({ grantId, grant }) => ({
        grantId,
        clientName: mcpClient(grant.clientId)?.name ?? grant.redirectHost,
        redirectHost: grant.redirectHost,
        scopes: grant.scopes,
        createdAtMs: grant.created.toMillis(),
        lastUsedAtMs: grant.lastUsedAt?.toMillis() ?? null,
        expiresAtMs: grant.expiresAt.toMillis(),
      }));
    return { connections };
  },

  mcpDisconnect: async (call) => {
    const { uid } = await requirePageAccount(call);
    const db = getFirestore();
    const gone = pageError("not-found", "Diese Verbindung gibt es nicht mehr.", "expired");
    const grantId = call.data?.grantId;
    if (!isDocId(grantId)) throw gone;
    const grantRef = mcpCollections(db).grants.doc(grantId);
    const grant = (await grantRef.get()).data();
    // Somebody else's looks the same as none.
    if ((grant?.userId as DocumentReference | undefined)?.id !== uid) throw gone;
    await revokeGrant(db, grantRef);
    return { ok: true };
  },
};
