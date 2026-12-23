// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// A change Claude proposes, from the tool to «Rückgängig» (ADR-0057).

import { test, expect } from "@playwright/test"
import { Timestamp } from "firebase-admin/firestore"
import { clearMcp, getAdminFirestore, signInWithGoogle } from "./helpers"
import { ADMIN_EMAIL } from "./global-setup"
import { callTool, connectedToken } from "./mcp-tool"

const RULE = "greeting_rules/e2e-saturday"
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240">' +
  '<circle cx="160" cy="120" r="70" fill="#e9b44c"/></svg>'

test.describe("Changes by Claude", () => {
  let token: string
  const rule = async () => (await getAdminFirestore().doc(RULE).get()).data()

  test.beforeEach(async ({ page }) => {
    await clearMcp()
    await getAdminFirestore()
      .doc(RULE)
      .set({
        name: "Samstag",
        when: { weekday: [6] },
        rank: 7,
        layout: "standard",
        illustration: null,
        texts: [{ title: "Hoi {name}!", line: "Schön, bisch da." }],
        active: true,
        modifiedBy: null,
        modifiedAt: Timestamp.now(),
      })
    token = await connectedToken()
    await page.goto("/")
    await signInWithGoogle(page, ADMIN_EMAIL)
    await expect(page.getByRole("heading", { name: "Verbundene Apps" })).toBeVisible()
  })

  test.afterAll(async () => {
    await clearMcp()
    const db = getAdminFirestore()
    for (const name of ["greeting_rules", "greeting_illustrations"]) {
      for (const doc of (await db.collection(name).get()).docs) await doc.ref.delete()
    }
  })

  test("is previewed, applied in part and undone", async ({ page }) => {
    const read = JSON.parse(await callTool(token, "query_data", { collection: "greeting_rules" }))
    const saturday = read.rows[0][0]
    const proposed = JSON.parse(
      await callTool(token, "propose_changes", {
        session: read.session,
        title: "Grüsse fürs Wochenende",
        operations: [
          { op: "set_greeting_picture", as: "sun", name: "Sonne", tint: "#dcebe6", svg: SVG },
          {
            op: "set_greeting",
            greeting: saturday,
            when: { weekday: [6, 7] },
            illustration: { new: "sun" },
            texts: [
              { title: "Schöns Wuchenänd!", line: "Viel Spass beim Werken." },
              { title: "Hoi {name}!", line: "Schön, bisch da." },
            ],
          },
          {
            op: "set_greeting",
            name: "Abend",
            when: { hour: { from: 18, to: 22 } },
            texts: [{ title: "Guete Abig, {name}!", line: "" }],
          },
        ],
      }),
    )

    await page.goto(proposed.link)
    const main = page.getByRole("main")
    await expect(page.getByRole("heading", { name: "Grüsse fürs Wochenende" })).toBeVisible()
    const items = main.locator("ul > li").filter({ has: page.getByRole("checkbox") })
    await expect(items).toHaveCount(3)
    await expect(items.nth(1)).toContainText("Samstag oder Sonntag")
    await expect(items.nth(1).getByTestId("scaled-stage")).toContainText("Schöns Wuchenänd!")
    // High enough that the bar at the bottom covers nothing.
    const size = page.viewportSize()!
    await page.setViewportSize({ ...size, height: 1800 })
    await expect(main).toHaveScreenshot("mcp-change.png", {
      maxDiffPixelRatio: 0.01,
      mask: [main.getByText("verfügbar bis")],
    })
    await page.setViewportSize(size)

    // Without its picture the greeting goes, too.
    await items.nth(0).getByRole("checkbox").uncheck()
    await expect(items.nth(1).getByRole("checkbox")).not.toBeChecked()
    await expect(items.nth(1).getByRole("checkbox")).toBeDisabled()
    await expect(page.getByRole("button", { name: "1 Änderung anwenden" })).toBeEnabled()
    await items.nth(0).getByRole("checkbox").check()
    await expect(items.nth(1).getByRole("checkbox")).toBeEnabled()
    await items.nth(1).getByRole("checkbox").check()
    await items.nth(2).getByRole("checkbox").uncheck()

    await page.getByRole("button", { name: "2 Änderungen anwenden" }).click()
    await expect(page.getByRole("status")).toContainText("angewendet")
    expect((await rule())!.when).toEqual({ weekday: [6, 7] })
    const told = JSON.parse(await callTool(token, "get_change", { change: proposed.change }))
    expect(told.status).toBe("applied")
    expect(told.operations.map((o: { operation: number }) => o.operation)).toEqual([0, 1])

    // Still there after a reload, from what is stored.
    await page.reload()
    await expect(main).toContainText("Schöns Wuchenänd!")
    await page.getByRole("button", { name: "Rückgängig" }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: "Rückgängig" }).click()
    await expect(main).toContainText("Rückgängig gemacht")
    expect((await rule())!.when).toEqual({ weekday: [6] })
    expect((await rule())!.illustration).toBeNull()
  })
})
