// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The two pages that show real names for Claude (ADR-0055). The spec plays
// Claude: it calls the MCP endpoint of the real functions with a token of its
// own and checks that the names stay on the page.

import { createHash, randomBytes } from "node:crypto"
import { Timestamp } from "firebase-admin/firestore"
import { test, expect } from "@playwright/test"
import { clearCollections, getAdminFirestore, signInWithEmailCode } from "./helpers"
import { ADMIN_EMAIL, ADMIN_UID, BILL_OVERDUE_ID } from "./global-setup"
import { MCP_ORIGIN } from "./mcp-client"

/** A connected app; how one connects is mcp-journey.spec.ts. */
async function connectedToken(): Promise<string> {
  const db = getAdminFirestore()
  const token = randomBytes(32).toString("base64url")
  const userId = db.doc(`users/${ADMIN_UID}`)
  const expiresAt = Timestamp.fromMillis(Date.now() + 3_600_000)
  const grantRef = await db.collection("mcpGrants").add({
    userId,
    clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    redirectHost: "claude.ai",
    scopes: ["read"],
    resource: `${MCP_ORIGIN}/mcp`,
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

/** What the tool returned, as the text that ends up in the chat. */
async function callTool(token: string, name: string, args: object): Promise<string> {
  const response = await fetch(`${MCP_ORIGIN}/mcp`, {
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
      method: "tools/call",
      params: { name, arguments: args },
    }),
  })
  const body = await response.text()
  const message = JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body)
  expect(message.result?.isError, body).toBeFalsy()
  return message.result.content[0].text
}

test.describe("Pages with real names", () => {
  let token: string
  // The invoice specs may have booked the seeded overdue bill as paid; the
  // screenshots of the specs after this one expect it as they left it.
  const bill = () => getAdminFirestore().doc(`bills/${BILL_OVERDUE_ID}`)
  let billBefore: { paidAt: unknown; paidVia: unknown }

  test.beforeAll(async () => {
    const { paidAt, paidVia } = (await bill().get()).data()!
    billBefore = { paidAt, paidVia }
    await bill().update({ paidAt: null, paidVia: null })
  })

  test.beforeEach(async ({ page }) => {
    await clearCollections("loginCodes", "mcpGrants")
    token = await connectedToken()
    await signInWithEmailCode(page, ADMIN_EMAIL)
    // The sign-in toast would sit in the captures.
    await expect(page.getByText("Erfolgreich angemeldet")).toHaveCount(0, { timeout: 10_000 })
  })

  test.afterAll(async () => {
    await bill().update(billBefore)
    await clearCollections("mcpGrants", "mcpTokens", "mcpSessions", "mcpQueries", "mcpViews")
  })

  test("the person fills in the blank; Claude gets handles", async ({ page }) => {
    const asked = JSON.parse(
      await callTool(token, "ask_for_person", {
        title: "Was ist noch offen?",
        collection: "bills",
        person_field: "userId",
        filters: [{ field: "status", op: "==", value: "overdue" }],
        fields: ["number", "amount", "created", "userId"],
      }),
    )

    // The server links to localhost:5189, which is this app.
    await page.goto(asked.link)
    await expect(page.getByRole("heading", { name: "Was ist noch offen?" })).toBeVisible()
    await page.getByLabel("Person", { exact: true }).fill("archi anna")
    await expect(page.getByRole("main")).toHaveScreenshot("mcp-query-pick.png", {
      maxDiffPixelRatio: 0.01,
    })
    await page.getByRole("button", { name: /Anna Architektin/ }).click()
    await page.getByRole("button", { name: "Abfrage ausführen" }).click()

    await expect(page.getByRole("status")).toBeVisible()
    await expect(page.getByRole("heading", { name: "Anna Architektin" })).toBeVisible()
    await expect(page.getByRole("main").getByRole("table")).toContainText("RE-002036")
    await expect(page.getByRole("main")).toHaveScreenshot("mcp-query-result.png", {
      maxDiffPixelRatio: 0.01,
    })

    const seenByClaude = await callTool(token, "get_person_query", { query: asked.query })
    expect(seenByClaude).not.toMatch(/Anna|Architektin/)
    expect(JSON.parse(seenByClaude).person).toMatch(/^person_/)
  })

  test("a view shows names and leaves Claude's text as text", async ({ page }) => {
    const overdue = JSON.parse(await callTool(token, "overdue_bills", {}))
    const person = overdue.columns.indexOf("userId")
    const amount = overdue.columns.indexOf("amount")
    const handle = overdue.rows[0][person]
    expect(handle).toMatch(/^person_/)
    const hostile = "<b>fett</b> ![x](https://evil.example/x) [Link](https://evil.example)"

    const outside: string[] = []
    page.on("request", (request) => {
      if (request.url().includes("evil.example")) outside.push(request.url())
    })
    const { link } = JSON.parse(
      await callTool(token, "save_view", {
        session: overdue.session,
        title: "Überfällige Rechnungen",
        blocks: [
          { kind: "heading", text: "Wer noch bezahlen muss" },
          { kind: "paragraph", text: `Am längsten wartet ${handle} . ${hostile}` },
          { kind: "list", items: ["Mahnung schicken", "Nachfragen"] },
          {
            kind: "table",
            columns: [{ label: "Person" }, { label: "Betrag", align: "right" }],
            rows: overdue.rows.map((row: unknown[]) => [row[person], row[amount]]),
          },
        ],
      }),
    )
    await page.goto(link)
    const main = page.getByRole("main")
    await expect(main.getByRole("table")).toContainText(/Anna Architektin|Bruno Bastler/)
    await expect(main).not.toContainText("person_")
    await expect(main).toContainText(hostile)
    await expect(main.locator("a, img, b, script, iframe")).toHaveCount(0)
    expect(outside).toEqual([])
    await expect(main).toHaveScreenshot("mcp-view.png", {
      mask: [page.getByText(/^Von Claude erstellt/)],
      maxDiffPixelRatio: 0.01,
    })
  })
})
