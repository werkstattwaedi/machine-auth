// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// For specs that need Claude's tools but not its sign-in: calls the MCP
// endpoint of the real functions with a token written by the spec.

import { createHash, randomBytes } from "node:crypto"
import { Timestamp } from "firebase-admin/firestore"
import { expect } from "@playwright/test"
import { APP_ORIGIN, getAdminAuth, getAdminFirestore } from "./helpers"
import { ADMIN_EMAIL, ADMIN_UID } from "./global-setup"

/** Approving takes a Google sign-in, so a connected account always has one. */
async function linkGoogle(): Promise<void> {
  const { providerData } = await getAdminAuth().getUser(ADMIN_UID)
  if (providerData.some((p) => p.providerId === "google.com")) return
  await getAdminAuth().updateUser(ADMIN_UID, {
    providerToLink: { providerId: "google.com", uid: "google-e2e-admin", email: ADMIN_EMAIL },
  })
}

/** A connected app; how one connects is mcp-journey.spec.ts. */
export async function connectedToken(): Promise<string> {
  await linkGoogle()
  const db = getAdminFirestore()
  const token = randomBytes(32).toString("base64url")
  const userId = db.doc(`users/${ADMIN_UID}`)
  const expiresAt = Timestamp.fromMillis(Date.now() + 3_600_000)
  const grantRef = await db.collection("mcpGrants").add({
    userId,
    clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    redirectHost: "claude.ai",
    scopes: ["read"],
    resource: `${APP_ORIGIN}/mcp`,
    created: Timestamp.now(),
    lastUsedAt: null,
    revokedAt: null,
    expiresAt,
  })
  await db
    .collection("mcpTokens")
    .doc(createHash("sha256").update(token).digest("hex"))
    .set({ kind: "access", userId, grantRef, usedAt: null, expiresAt })
  return token
}

/** Sends one request to the server; returns its result. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function request(token: string, method: string, params: object): Promise<any> {
  const response = await fetch(`${APP_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  })
  const body = await response.text()
  const message = JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body)
  expect(message.result, body).toBeTruthy()
  return message.result
}

/** What the tool returned, as the text that ends up in the chat. */
export async function callTool(token: string, name: string, args: object): Promise<string> {
  const result = await request(token, "tools/call", { name, arguments: args })
  expect(result.isError, JSON.stringify(result)).toBeFalsy()
  return result.content[0].text
}

/** The HTML of the card that belongs to a tool. */
export async function cardOf(token: string, name: string): Promise<string> {
  const { tools } = await request(token, "tools/list", {})
  const tool = tools.find((t: { name: string }) => t.name === name)
  const uri = tool._meta.ui.resourceUri
  return (await request(token, "resources/read", { uri })).contents[0].text
}

/** Saves a page the way Claude does; returns its id and link. */
export async function savePage(
  token: string,
  page: { title?: string; html: string; data?: object },
): Promise<{ page: string; link: string; session: string }> {
  return JSON.parse(await callTool(token, "save_page", { title: "Test", data: {}, ...page }))
}
