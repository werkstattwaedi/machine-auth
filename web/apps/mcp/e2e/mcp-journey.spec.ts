// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// ADR-0055 from the first request to the last refusal, with nothing mocked:
// Claude's part is the official MCP client, the person's part the browser.

import { UnauthorizedError } from "@modelcontextprotocol/client"
import { test, expect } from "@playwright/test"
import { clearMcp, getAdminFirestore, innerFrame, signInWithGoogle, waitForAdminClaim } from "./helpers"
import { ADMIN_EMAIL, ADMIN_UID, BILL_OVERDUE_ID } from "./global-setup"
import { awaitCallback, ClaudeCode } from "./mcp-client"
import { OVERDUE_PAGE } from "./overdue-page"

test.describe("Claude, from connecting to disconnecting", () => {
  const db = getAdminFirestore()
  const admin = db.doc(`users/${ADMIN_UID}`)
  const claude = new ClaudeCode()

  test.beforeAll(clearMcp)

  test.afterAll(async () => {
    await claude.close()
    await admin.update({ roles: ["admin"] })
    await db.doc(`bills/${BILL_OVERDUE_ID}`).update({ amount: 40 })
    await waitForAdminClaim(ADMIN_UID)
    await clearMcp()
  })

  test("sign-in, queries, names on our pages only, and the end of it", async ({ page }) => {
    test.setTimeout(120_000)

    // --- Discovery, sign-in, approval, tokens
    const callback = await awaitCallback(page)
    await page.goto(await claude.signInUrl())
    await signInWithGoogle(page, ADMIN_EMAIL)
    await expect(page.getByRole("heading", { name: "Claude Code verbinden" })).toBeVisible()
    await expect(page.getByRole("definition").filter({ hasText: "localhost:4711" })).toBeVisible()
    await page.getByRole("button", { name: "Verbinden" }).click()
    const answer = await callback()
    expect(answer.searchParams.get("state")).toBe(claude.state)
    await claude.finishSignIn(answer)

    // --- What Claude can ask
    expect(await claude.toolNames()).toEqual([
      "ask_for_person",
      "describe_changes",
      "describe_data",
      "get_change",
      "get_person_query",
      "get_selection",
      "overdue_bills",
      "propose_changes",
      "query_data",
      "save_page",
      "search_catalog",
    ])
    const catalog = await claude.call("search_catalog", { text: "ahorn" })
    expect(catalog.rows.length).toBeGreaterThan(0)
    expect(JSON.stringify(catalog.rows)).toMatch(/ahorn/i)

    const { session } = catalog
    const overdue = await claude.call("overdue_bills", { session })
    const at = (row: unknown[], column: string) => row[overdue.columns.indexOf(column)]
    const row = overdue.rows.find((r: unknown[]) => at(r, "_synthetic.number") === "RE-002036")
    const person = at(row, "userId") as string
    expect(person).toMatch(/^users\//)

    // --- Follow-up by handle
    const theirs = await claude.call("query_data", {
      session,
      collection: "bills",
      filters: [{ field: "userId", op: "==", value: person }],
      fields: ["_synthetic.number", "userId"],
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
      filters: [{ field: "_synthetic.status", op: "in", value: ["open", "overdue"] }],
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

    // --- A page by Claude: names and numbers come from the server
    const saved = await claude.call("save_page", {
      session,
      ...OVERDUE_PAGE,
      title: `Überfällig, zuerst ${person}`,
    })
    expect((await claude.call("get_selection", { page: saved.page })).status).toBe("waiting")
    await page.goto(saved.link)
    await expect(
      page.getByRole("heading", { name: "Überfällig, zuerst Anna Architektin" }),
    ).toBeVisible()
    const rows = innerFrame(page).locator("tbody tr")
    const annas = rows.filter({ hasText: "Anna Architektin" })
    await expect(rows).toHaveCount(3)
    await expect(annas).toContainText("RE-002036")
    await expect(annas).toContainText("CHF 40.00")

    // Read again each time it is opened
    await db.doc(`bills/${BILL_OVERDUE_ID}`).update({ amount: 47.5 })
    await page.getByRole("button", { name: "Neu laden" }).click()
    await expect(annas).toContainText("CHF 47.50")

    // --- What the person selects there reaches Claude as handles
    await annas.getByRole("checkbox").check()
    await page.getByRole("button", { name: "An Claude übergeben" }).click()
    await expect(page.getByText("1 übergeben")).toBeVisible()
    const selection = await claude.call("get_selection", { page: saved.page })
    expect(selection).toEqual({ handles: [at(row, "id")] })
    const chosen = await claude.call("query_data", {
      session,
      collection: "bills",
      filters: [{ field: "id", op: "==", value: selection.handles[0] }],
      fields: ["_synthetic.number", "amount", "userId"],
    })
    expect(chosen.rows).toEqual([[selection.handles[0], "RE-002036", 47.5, person]])

    // --- Without the admin role the next call is refused, with it allowed
    const next = { session, collection: "bills" }
    await admin.update({ roles: [] })
    const refused = await claude.callRaw("query_data", next)
    expect(refused).toEqual({ text: "This account has no access.", isError: true })
    await admin.update({ roles: ["admin"] })
    await claude.call("query_data", next)
    await waitForAdminClaim(ADMIN_UID)

    // --- Disconnecting ends tokens and pages at once
    await page.goto(asked.link)
    await page.getByRole("button", { name: "Konto-Menü" }).click()
    await page.getByRole("menuitem", { name: "Verbundene Apps" }).click()
    const connection = page.getByRole("row").filter({ hasText: "Claude Code" })
    await connection.getByRole("button", { name: "Trennen" }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Trennen" }).click()
    await expect(page.getByText("Keine App verbunden")).toBeVisible()
    // Refused with its access token and then with its refresh token.
    await expect(claude.callRaw("query_data", next)).rejects.toThrow(UnauthorizedError)
    await page.goto(saved.link)
    await expect(page.getByRole("heading", { name: /nicht mehr verfügbar/ })).toBeVisible()

    // --- And no name ever reached the transcript
    const transcript = claude.transcript.join("\n")
    expect(transcript).not.toMatch(/Anna|Architektin|Bruno|Bastler/)
    expect(transcript).not.toContain("@")
    expect(transcript).not.toContain(BILL_OVERDUE_ID)
  })
})
