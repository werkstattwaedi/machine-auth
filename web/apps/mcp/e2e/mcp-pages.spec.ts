// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The pages that show real names for Claude (ADR-0055). The spec plays
// Claude: it calls the MCP endpoint of the real functions with a token of its
// own and checks that the names stay on the page.

import { test, expect } from "@playwright/test"
import { clearMcp, getAdminFirestore, innerFrame, signInWithGoogle } from "./helpers"
import { ADMIN_EMAIL } from "./global-setup"
import { callTool, connectedToken, savePage } from "./mcp-tool"
import { OVERDUE_PAGE } from "./overdue-page"

test.describe("Pages with real names", () => {
  let token: string

  test.beforeEach(async ({ page }) => {
    await clearMcp()
    token = await connectedToken()
    await page.goto("/")
    await signInWithGoogle(page, ADMIN_EMAIL)
    await expect(page.getByRole("heading", { name: "Verbundene Apps" })).toBeVisible()
  })

  test.afterAll(clearMcp)

  test("the person fills in the blank; Claude gets handles", async ({ page }) => {
    const asked = JSON.parse(
      await callTool(token, "ask_for_person", {
        title: "Was ist noch offen?",
        collection: "bills",
        person_field: "userId",
        filters: [{ field: "_synthetic.status", op: "==", value: "overdue" }],
        fields: ["_synthetic.number", "amount", "created", "userId"],
      }),
    )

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
    expect(JSON.parse(seenByClaude).person).toMatch(/^users\//)
  })

  test("a page with a chart and a table, and a selection back to Claude", async ({ page }) => {
    const saved = await savePage(token, OVERDUE_PAGE)
    await page.goto(saved.link)
    const main = page.getByRole("main")
    const claude = innerFrame(page)

    await expect(claude.getByRole("table")).toContainText("Anna Architektin")
    await expect(claude.getByRole("table")).toContainText("Bruno Bastler")
    // The bars and the table come from the same rows.
    await expect(claude.locator("svg text.name")).toHaveCount(3)
    expect(await claude.locator("body").innerText()).not.toContain("users/")
    // Around the frame it says who made it and what was read.
    await expect(main).toContainText("Von Claude erstellt")
    await expect(main.getByRole("list", { name: "Gelesene Daten" })).toContainText(/Rechnung/)

    // Sort and filter are Claude's own code.
    const amounts = () => claude.locator("tbody tr td:last-child").allInnerTexts()
    await claude.getByRole("button", { name: "Betrag" }).click()
    expect(await amounts()).toEqual(["CHF 12.50", "CHF 40.00", "CHF 210.00"])
    await claude.getByRole("button", { name: "Betrag" }).click()
    expect(await amounts()).toEqual(["CHF 210.00", "CHF 40.00", "CHF 12.50"])
    await claude.getByRole("searchbox").fill("bruno")
    await expect(claude.locator("tbody tr")).toHaveCount(2)

    const handOver = main.getByRole("button", { name: "An Claude übergeben" })
    await expect(handOver).toBeHidden()
    await expect(main).toHaveScreenshot("mcp-page.png", {
      // Claude's page counts days; ours names the time.
      mask: [main.locator("iframe"), main.getByText(/Daten vom|^Erstellt am/)],
      maxDiffPixelRatio: 0.01,
    })
    expect(JSON.parse(await callTool(token, "get_selection", { page: saved.page })).status).toBe(
      "waiting",
    )
    for (const box of await claude.getByRole("checkbox").all()) await box.check()
    await expect(main.getByText("2 ausgewählt")).toBeVisible()
    await handOver.click()
    await expect(main.getByText("2 übergeben")).toBeVisible()
    const selection = await callTool(token, "get_selection", { page: saved.page })
    expect(JSON.parse(selection).handles).toHaveLength(2)
    expect(selection).not.toMatch(/Anna|Bruno|Bastler/)
  })

  test("a page whose code fails says so", async ({ page }) => {
    const note = innerFrame(page).getByText("Ein Teil dieser Seite funktioniert nicht")
    for (const [html, fails] of [
      ["<script>localStorage.getItem('sort')</script>", true],
      ["<script>setTimeout(() => oww.data.nothing.rows)</script>", true],
      ["<script>const = 1</script>", true],
      ['<button onclick="x()">x</button>', true],
      ["<p>x</p><script>oww.select([null, undefined])</script>", false],
    ] as const) {
      const { link } = await savePage(token, { html })
      await page.goto(link)
      await expect(innerFrame(page).locator("body")).toBeAttached()
      if (fails) await expect(note, html).toHaveCount(1)
      else {
        await page.waitForTimeout(500)
        await expect(note, html).toHaveCount(0)
        await expect(page.getByRole("main")).not.toContainText("Auswahl ungültig")
      }
    }
  })

  test("fits a phone, and shows new data after reloading", async ({ page }) => {
    const { link } = await savePage(token, OVERDUE_PAGE)
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto(link)
    await expect(innerFrame(page).getByRole("table")).toBeVisible()
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0)
    const frame = (await page.locator("main iframe").boundingBox())!
    expect(frame.width).toBeGreaterThan(330)
    expect(frame.height).toBeGreaterThan(400)

    const bill = getAdminFirestore().doc("bills/e2e-bill-overdue-2")
    await bill.update({ amount: 333 })
    try {
      await page.getByRole("button", { name: "Neu laden" }).click()
      await expect(innerFrame(page).getByRole("table")).toContainText("CHF 333.00")
    } finally {
      await bill.update({ amount: 210 })
    }
  })

  test("what is encrypted in the text and the title becomes readable, never markup", async ({ page }) => {
    const user = getAdminFirestore().doc("users/e2e-dir-bruno")
    const hostile = '</script><img src=x onerror="document.body.dataset.hit=1">'
    const overdue = JSON.parse(await callTool(token, "overdue_bills", {}))
    const at = (name: string) => overdue.columns.indexOf(name)
    const handle = overdue.rows.find((r: unknown[]) => r[at("amount")] === 210)[at("userId")]
    const { columns, rows } = JSON.parse(
      await callTool(token, "query_data", {
        session: overdue.session,
        collection: "users",
        filters: [{ field: "id", op: "==", value: handle }],
        fields: ["lastName"],
      }),
    )
    const lastName = rows[0][columns.indexOf("lastName")]
    expect(lastName).toMatch(/^hidden_/)
    await user.update({ firstName: hostile })
    try {
      const { link } = JSON.parse(
        await callTool(token, "save_page", {
          session: overdue.session,
          title: `Offen bei ${handle}`,
          html:
            `<!doctype html><html><head><title>x</title></head><body><p id="a">Zuerst ${handle} anrufen.</p>` +
            `<p id="c">Nachname: ${lastName}/${lastName}</p><p id="b"></p><script>setTimeout(()=>{b.textContent="Dann ${handle}"},50)</script></body></html>`,
          data: OVERDUE_PAGE.data,
        }),
      )
      await page.goto(link)
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Offen bei ${hostile} Bastler`)
      const claude = innerFrame(page)
      await expect(claude.locator("#a")).toHaveText(`Zuerst ${hostile} Bastler anrufen.`)
      await expect(claude.locator("#b")).toHaveText(`Dann ${hostile} Bastler`)
      await expect(claude.locator("#c")).toHaveText("Nachname: Bastler/Bastler")
      await expect(claude.locator("img, [data-hit]")).toHaveCount(0)
      await expect(page.getByRole("main").locator("img")).toHaveCount(0)
    } finally {
      await user.update({ firstName: "Bruno" })
    }
  })
})
