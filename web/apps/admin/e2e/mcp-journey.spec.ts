// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// ADR-0055 from the first request to the last refusal, with nothing mocked:
// Claude's part is the official MCP client, the person's part the browser.

import { UnauthorizedError } from "@modelcontextprotocol/client"
import { test, expect } from "@playwright/test"
import {
  clearCollections,
  getAdminAuth,
  getAdminFirestore,
  waitForCustomClaim,
} from "./helpers"
import { ADMIN_EMAIL, ADMIN_UID, BILL_OVERDUE_ID } from "./global-setup"
import { awaitCallback, chooseGoogleAccount, ClaudeCode, enterEmailCode } from "./mcp-client"

const MCP_COLLECTIONS = [
  "mcpAuthRequests",
  "mcpAuthCodes",
  "mcpGrants",
  "mcpTokens",
  "mcpSessions",
  "mcpQueries",
  "mcpViews",
]

test.describe("Claude, from connecting to disconnecting", () => {
  const db = getAdminFirestore()
  const admin = db.doc(`users/${ADMIN_UID}`)
  const bill = db.doc(`bills/${BILL_OVERDUE_ID}`)
  const claude = new ClaudeCode()
  // The invoice specs may have booked it as paid; later screenshots expect it
  // as they left it.
  let billBefore: { paidAt: unknown; paidVia: unknown }

  test.beforeAll(async () => {
    await clearCollections("loginCodes", ...MCP_COLLECTIONS)
    const { paidAt, paidVia } = (await bill.get()).data()!
    billBefore = { paidAt, paidVia }
    await bill.update({ paidAt: null, paidVia: null })
  })

  test.afterAll(async () => {
    await claude.close()
    await bill.update(billBefore)
    await admin.update({ roles: ["admin"] })
    await waitForCustomClaim(ADMIN_UID, "admin")
    // Other specs expect the admin without a Google sign-in.
    await getAdminAuth()
      .updateUser(ADMIN_UID, { providersToUnlink: ["google.com"] })
      .catch(() => undefined)
    await clearCollections(...MCP_COLLECTIONS)
  })

  test("sign-in, queries, names on our pages only, and the end of it", async ({ page }) => {
    test.setTimeout(120_000)

    // --- Discovery, sign-in, approval, tokens
    const callback = await awaitCallback(page)
    await page.goto(await claude.signInUrl())
    await page.waitForURL(/\/login/)
    const { code } = await enterEmailCode(page)
    await page.getByTestId("login-code-input").fill(code)
    await page.getByTestId("login-code-submit").click()
    await expect(page.getByRole("heading", { name: "Claude Code verbinden" })).toBeVisible()
    await expect(page.getByRole("definition").filter({ hasText: "localhost:4711" })).toBeVisible()
    // A code from the mailbox is not enough to approve.
    await page.getByRole("button", { name: "Verbinden" }).click()
    await chooseGoogleAccount(page, ADMIN_EMAIL)
    const answer = await callback()
    expect(answer.searchParams.get("state")).toBe(claude.state)
    await claude.finishSignIn(answer)

    // --- What Claude can ask
    expect(await claude.toolNames()).toEqual([
      "ask_for_person",
      "describe_data",
      "get_person_query",
      "overdue_bills",
      "query_data",
      "save_view",
      "search_catalog",
    ])
    const catalog = await claude.call("search_catalog", { text: "ahorn" })
    expect(catalog.rows.length).toBeGreaterThan(0)
    expect(JSON.stringify(catalog.rows)).toMatch(/ahorn/i)

    const { session } = catalog
    const overdue = await claude.call("overdue_bills", { session })
    const at = (row: unknown[], column: string) => row[overdue.columns.indexOf(column)]
    const row = overdue.rows.find((r: unknown[]) => at(r, "number") === "RE-002036")
    const person = at(row, "userId") as string
    expect(person).toMatch(/^person_/)

    // --- Follow-up by handle
    const theirs = await claude.call("query_data", {
      session,
      collection: "bills",
      filters: [{ field: "userId", op: "==", value: person }],
      fields: ["number", "userId"],
    })
    expect(theirs.rows.length).toBeGreaterThan(0)
    expect(theirs.rows.every((r: unknown[]) => r.includes(person))).toBe(true)
    expect(JSON.stringify(theirs.rows)).toContain("RE-002036")

    // --- The person fills in the blank
    const asked = await claude.call("ask_for_person", {
      session,
      title: "Was ist noch offen?",
      collection: "bills",
      person_field: "userId",
      filters: [{ field: "status", op: "in", value: ["open", "overdue"] }],
    })
    expect((await claude.call("get_person_query", { query: asked.query })).status).toBe("waiting")
    await page.goto(asked.link)
    await page.getByLabel("Person", { exact: true }).fill("anna archi")
    await page.getByRole("button", { name: /Anna Architektin/ }).click()
    await page.getByRole("button", { name: "Abfrage ausführen" }).click()
    await expect(page.getByRole("heading", { name: "Anna Architektin" })).toBeVisible()
    await expect(page.getByRole("main").getByRole("table")).toContainText("RE-002036")
    const filled = await claude.call("get_person_query", { query: asked.query })
    expect(filled.person).toBe(person)
    expect(JSON.stringify(filled.rows)).toContain("RE-002036")

    // --- A view with real names
    const { link: view } = await claude.call("save_view", {
      session,
      title: "Überfällig",
      blocks: [{ kind: "paragraph", text: `Zuerst ${person} anrufen.` }],
    })
    await page.goto(view)
    await expect(page.getByText("Zuerst Anna Architektin anrufen.")).toBeVisible()

    // --- Without the admin role the next call is refused, with it allowed
    const next = { session, collection: "bills" }
    await admin.update({ roles: [] })
    const refused = await claude.callRaw("query_data", next)
    expect(refused).toEqual({ text: "This account has no access.", isError: true })
    await admin.update({ roles: ["admin"] })
    await claude.call("query_data", next)
    await waitForCustomClaim(ADMIN_UID, "admin")

    // --- Disconnecting ends tokens and pages at once
    await page.goto("/users")
    await page.getByRole("button", { name: "Konto-Menü" }).click()
    await page.getByRole("menuitem", { name: "Verbundene Apps" }).click()
    const connection = page.getByRole("row").filter({ hasText: "Claude Code" })
    await connection.getByRole("button", { name: "Trennen" }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Trennen" }).click()
    await expect(page.getByText("Keine App verbunden")).toBeVisible()
    // Refused with its access token and then with its refresh token.
    await expect(claude.callRaw("query_data", next)).rejects.toThrow(UnauthorizedError)
    await page.goto(view)
    await expect(page.getByRole("heading", { name: /nicht mehr verfügbar/ })).toBeVisible()

    // --- And no name ever reached the transcript
    const transcript = claude.transcript.join("\n")
    expect(transcript).not.toMatch(/Anna|Architektin|Bruno|Bastler/)
    expect(transcript).not.toContain("@")
    expect(transcript).not.toContain(BILL_OVERDUE_ID)
  })
})
