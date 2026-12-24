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
    // The other specs count the bills there are.
    const person = db.doc("users/e2e-erika")
    for (const name of ["bills", "checkouts"]) {
      const theirs = await db.collection(name).where("userId", "==", person).get()
      for (const doc of theirs.docs) await db.recursiveDelete(doc.ref)
    }
    for (const doc of [person, db.doc("config/pricing"), db.doc("config/billing")]) {
      await doc.delete()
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

  test("corrects a visit with a bill, and says that it is final", async ({ page }) => {
    const db = getAdminFirestore()
    const at = Timestamp.fromDate(new Date("2026-08-12T10:00:00Z"))
    const [visit, bill, person] = ["checkouts/e2e-v", "bills/e2e-b", "users/e2e-erika"].map(
      (path) => db.doc(path),
    )
    await db
      .doc("config/pricing")
      .set(
        {
          entryFees: { erwachsen: { regular: 15 } },
          workshops: { holz: { label: "Holz", order: 1 } },
        },
        { merge: true },
      )
    await db
      .doc("config/billing")
      .set({ nextBillNumber: 100, referenceNumberFormat: "shifted-v1" }, { merge: true })
    await person.set({
      firstName: "Erika",
      lastName: "Muster",
      email: "erika@example.com",
      permissions: {},
      roles: [],
      created: at,
    })
    await visit.set({
      userId: person,
      status: "closed",
      usageType: "regular",
      created: at,
      closedAt: at,
      workshopsVisited: ["holz"],
      persons: [
        {
          name: "Erika Muster",
          email: "erika@example.com",
          userType: "erwachsen",
          usageType: "regular",
          userRef: person,
        },
      ],
      billRef: bill,
      paymentMethod: "rechnung",
      summary: {
        totalPrice: 25,
        entryFees: 15,
        machineCost: 0,
        materialCost: 10,
        tip: 0,
        discountAmount: 0,
      },
    })
    await visit.collection("items").doc("screws").set({
      workshop: "holz",
      description: "Schrauben",
      origin: "manual",
      type: "material",
      catalogId: null,
      pricingModel: "count",
      created: at,
      quantity: 5,
      unitPrice: 2,
      totalPrice: 10,
    })
    await bill.set({
      userId: person,
      checkouts: [visit],
      referenceNumber: 42000010,
      amount: 25,
      currency: "CHF",
      storagePath: "invoices/e2e-b.pdf",
      created: at,
      paidAt: null,
      paidVia: null,
      pdfGeneratedAt: at,
      emailSentAt: at,
      paymentMethodConfirmationTime: at,
      paymentMethodConfirmationSource: "user",
      paymentMethod: "rechnung",
      document: "rechnung",
      kind: "invoice",
      aggregatedIntoBillRef: null,
      source: "checkout",
      cancelledAt: null,
    })

    const visits = JSON.parse(await callTool(token, "query_data", { collection: "checkouts" }))
    const { session } = visits
    const of = visits.rows[0][0] as string
    const lines = JSON.parse(
      await callTool(token, "query_data", { session, collection: "checkouts/items", parent: of }),
    )
    const line = lines.rows[0][0] as string
    const proposed = JSON.parse(
      await callTool(token, "propose_changes", {
        session,
        title: "Weniger Schrauben",
        operations: [
          {
            op: "correct_visit",
            reason: "wrong_quantity",
            visits: [{ visit: of, lines: [{ line, quantity: 3 }] }],
          },
        ],
      }),
    )
    expect(JSON.stringify(proposed)).not.toContain("Muster")

    await page.goto(proposed.link)
    const main = page.getByRole("main")
    await expect(main).toContainText("5 Stk, CHF 10.00 → 3 Stk, CHF 6.00")
    await expect(main).toContainText("Erika Muster bekommt die neue Rechnung per Mail")
    await expect(main).toContainText("Lässt sich nicht rückgängig machen.")
    await main.getByText("Einzelheiten").click()

    await page.getByRole("button", { name: "1 Änderung anwenden" }).click()
    await expect(page.getByRole("status")).toContainText("angewendet", { timeout: 30_000 })
    await expect(page.getByRole("button", { name: "Rückgängig" })).toHaveCount(0)
    const next = await (await bill.get()).get("supersededByBillRef").get()
    expect(next.get("amount")).toBe(21)
    expect(next.get("referenceNumber")).toBe(42000011)
  })
})
