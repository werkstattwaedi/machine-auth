// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test, expect } from "@playwright/test"
import { clearCollections, getAdminFirestore, signInWithEmailCode } from "./helpers"
import { ADMIN_EMAIL } from "./global-setup"

test.describe("Inventar workspace", () => {
  test.beforeEach(async () => {
    await clearCollections("loginCodes")
  })

  test("browse tab lists the catalog with the import banner", async ({
    page,
  }) => {
    await signInWithEmailCode(page, ADMIN_EMAIL)
    await page.goto("/materials")

    await expect(page.getByText(/Excel-Import/)).toBeVisible()
    await expect(page.getByText("Ahorn 30 mm")).toBeVisible()
    await expect(page.getByText("Eiche 40 mm")).toBeVisible()

    await expect(page).toHaveScreenshot("inventory-browse.png", {
      fullPage: false,
      maxDiffPixelRatio: 0.01,
    })
  })

  test("a CSV file is checked, shown and applied", async ({ page }) => {
    const catalog = getAdminFirestore().collection("catalog")
    const before = (await catalog.get()).docs
    const header = "Code;Etikett Name;Etikett Mass;Werkstatt;Kategorie;Einheit;Preis Einheit Verkauf\n"
    const rows = ["3001;Ahorn;30 mm;Holz;Massivholz;m2;130.50"]
    for (let i = 0; i < 4; i++) rows.push(`391${i};Esche;${20 + i} mm;Holz;Massivholz;m2;9${i}`)
    const choose = (csv: string) =>
      page.locator("input[type=file]").setInputFiles({
        name: "holz.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(header + csv, "latin1"),
      })

    try {
      await signInWithEmailCode(page, ADMIN_EMAIL)
      await page.goto("/materials/import")
      await choose(`${rows[0]}\n;Ulme;20 mm;Holz;Massivholz;m2;80\n`)
      await expect(page.getByText(/Code fehlt bei Ulme\. Frei ist \d{4}\./)).toBeVisible()
      await expect(page.getByRole("button", { name: "Übernehmen" })).toHaveCount(0)

      await choose(rows.join("\n"))
      const added = page.locator("details", { hasText: "Neu (4)" })
      await expect(added).toContainText("3910 Esche 20 mm")
      await expect(page.locator("details", { hasText: "Ausgeschaltet" })).toContainText("Eiche")
      expect((await catalog.where("code", "==", "3910").get()).empty).toBe(true)

      await page.getByRole("button", { name: "Übernehmen" }).click()
      await expect(page.getByRole("status")).toHaveText("Übernommen")
      const [ash] = (await catalog.where("code", "==", "3910").get()).docs
      expect(ash.get("variants")[0].unitPrice.default).toBe(90)
    } finally {
      // The other tests share this catalog.
      for (const { ref } of (await catalog.get()).docs) await ref.delete()
      for (const doc of before) await doc.ref.set(doc.data())
    }
  })

  test("price lists tab flags the stale Aushang", async ({ page }) => {
    await signInWithEmailCode(page, ADMIN_EMAIL)
    await page.goto("/price-lists")

    const row = page.getByRole("row", { name: /Holz — Aushang Werkstatt/ })
    await expect(row.getByText("veraltet")).toBeVisible()

    await expect(page).toHaveScreenshot("inventory-price-lists.png", {
      fullPage: false,
      maxDiffPixelRatio: 0.01,
    })
  })

  test("label cart: add item, preview renders, cart clears", async ({
    page,
  }) => {
    await signInWithEmailCode(page, ADMIN_EMAIL)
    await page.goto("/materials/labels")

    // Add the first match (catalog is code-sorted, so Ahorn/3001 leads).
    await expect(page.getByText("Ahorn 30 mm")).toBeVisible()
    await page.getByRole("button", { name: "Hinzufügen" }).first().click()

    await expect(page.getByText("Etiketten-Korb · 1")).toBeVisible()
    // The WYSIWYG preview must actually rasterise.
    await expect(
      page.getByTestId("label-preview").first(),
    ).toHaveAttribute("data-ready", "true")
    await expect(
      page.getByRole("button", { name: /An Etikettendrucker senden \(1\)/ }),
    ).toBeVisible()

    await expect(page).toHaveScreenshot("inventory-labels-cart.png", {
      fullPage: false,
      maxDiffPixelRatio: 0.01,
    })

    // Switching the format re-renders the cart's labels on the wider tape:
    // 100 mm at 360 DPI long, the 36 mm tape's 454 pins high.
    await page.getByRole("button", { name: "36 × 100 mm" }).click()
    const canvas = page.getByTestId("label-preview-canvas").first()
    await expect(canvas).toHaveAttribute("data-bitmap-width", "1417")
    await expect(canvas).toHaveAttribute("data-bitmap-height", "454")

    // "Alle Treffer hinzufügen" pulls in the rest; "Korb leeren" resets.
    await page.getByRole("button", { name: /Alle Treffer hinzufügen/ }).click()
    await expect(page.getByText("Etiketten-Korb · 2")).toBeVisible()
    await page.getByRole("button", { name: "Korb leeren" }).click()
    await expect(page.getByText("Korb ist leer")).toBeVisible()
  })
})
