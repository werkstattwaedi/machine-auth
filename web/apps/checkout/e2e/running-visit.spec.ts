// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The Besuch step while a visit runs (#872): where an open checkout is picked
 * up, cancelling it while nothing is recorded, and the step indicator as a
 * way back and forth.
 */

import { test, expect, type Page } from "@playwright/test"
import { FieldValue, Timestamp } from "firebase-admin/firestore"
import { readFileSync } from "fs"
import path from "path"
import { fileURLToPath } from "url"
import {
  clearCheckoutsDeep,
  clearCollections,
  getAdminFirestore,
  getBillDocs,
  installFakeKioskBridge,
  KIOSK_DESKTOP_ONLY,
  waitForLoginCode,
} from "./helpers"
import { AUTH_USER_EMAIL, NFC_TAG_UID, NFC_USER_ID } from "./global-setup"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DAY_MS = 24 * 3600 * 1000

async function seedVisit(
  uid: string,
  name: string,
  opts: { recorded?: boolean; created?: Date } = {},
) {
  const db = getAdminFirestore()
  const userRef = db.doc(`users/${uid}`)
  const created = opts.created
    ? Timestamp.fromDate(opts.created)
    : Timestamp.now()
  const ref = await db.collection("checkouts").add({
    userId: userRef,
    status: "open",
    usageType: "regular",
    created,
    workshopsVisited: opts.recorded ? ["holz"] : [],
    persons: [
      {
        name,
        email: "",
        userType: "erwachsen",
        usageType: "regular",
        userRef,
      },
    ],
    modifiedBy: uid,
    modifiedAt: created,
    firebaseUid: uid,
  })
  if (opts.recorded) {
    await ref.collection("items").add({
      workshop: "holz",
      description: "Sperrholz Birke",
      origin: "manual",
      type: "material",
      catalogId: null,
      pricingModel: "direct",
      created,
      quantity: 1,
      unitPrice: 12,
      totalPrice: 12,
      formInputs: null,
    })
  }
  return ref
}

async function tapAtKiosk(page: Page) {
  const { picc, cmac } = JSON.parse(
    readFileSync(path.resolve(__dirname, ".e2e-data.json"), "utf-8"),
  ) as { picc: string; cmac: string }
  await installFakeKioskBridge(page)
  await page.goto(`/checkin?kiosk=&picc=${picc}&cmac=${cmac}`)
}

async function signIn(page: Page) {
  await page.goto("/login?redirect=/")
  await page.getByTestId("login-email-input").fill(AUTH_USER_EMAIL)
  await page.getByTestId("login-email-submit").click()
  const entry = await waitForLoginCode(AUTH_USER_EMAIL)
  await page.getByTestId("login-code-input").fill(entry!.code)
  await page.getByTestId("login-code-submit").click()
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 10_000,
  })
  // A fresh page load: the sign-in's toast would cover the footer.
  await page.goto("/")
}

const cancelButton = (page: Page) =>
  page.getByRole("button", { name: "Besuch stornieren" })
const step = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Schritte" })
    .getByRole("button", { name })

test.beforeEach(async () => {
  await clearCheckoutsDeep()
  await clearCollections("bills", "loginCodes")
  // The seeded picc encodes counter=0; reset the SDM replay defense.
  await getAdminFirestore()
    .doc(`tokens/${NFC_TAG_UID}`)
    .update({ lastSdmCounter: FieldValue.delete() })
})

test.afterEach(() => clearCheckoutsDeep())

test.describe("at the kiosk", () => {
  test.beforeEach(({ isMobile }) => {
    test.skip(isMobile, KIOSK_DESKTOP_ONLY)
  })

  test("a repeat tap lands on Besuch; an empty visit can be cancelled", async ({
    page,
  }) => {
    const visit = await seedVisit(NFC_USER_ID, "NFC Tester")
    await tapAtKiosk(page)

    await expect(cancelButton(page)).toBeEnabled({ timeout: 15_000 })
    await expect(page).toHaveURL(/\/checkin/)
    await expect(page.getByRole("button", { name: /Besuch starten/ })).toHaveCount(0)
    await expect(page.getByRole("button", { name: /Zum Check Out/ })).toHaveCount(0)
    await page.mouse.move(0, 0)
    await expect(page).toHaveScreenshot("visit-running-kiosk-empty.png")

    await cancelButton(page).click()
    const dialog = page.getByRole("alertdialog")
    await dialog.getByRole("button", { name: "Besuch stornieren" }).click()

    // The kiosk is reset, and the start screen says what happened.
    await expect(page.getByText("Besuch storniert", { exact: false })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByTestId("checkin-seg-account")).toBeVisible()
    await expect(page).not.toHaveURL(/cancelled/)
    expect((await visit.get()).get("status")).toBe("cancelled")
    expect(await getBillDocs()).toHaveLength(0)
  })

  test("a visit from an earlier day lands on Check Out", async ({ page }) => {
    await seedVisit(NFC_USER_ID, "NFC Tester", {
      created: new Date(Date.now() - 2 * DAY_MS),
    })
    await tapAtKiosk(page)
    await page.waitForURL("**/checkout?*", { timeout: 15_000 })
    // The way back stays open, without being forwarded again.
    await step(page, "Besuch").click()
    await expect(page.getByTestId("identity-strip")).toBeVisible()
  })
})

test.describe("on an own device", () => {
  const uid = () => process.env.E2E_AUTH_USER_UID!

  test("empty visit: cancel dialog, then a fresh check-in", async ({ page }) => {
    const visit = await seedVisit(uid(), "E2E Testuser")
    await signIn(page)
    await expect(cancelButton(page)).toBeEnabled({ timeout: 15_000 })
    await page.mouse.move(0, 0)
    await expect(page).toHaveScreenshot("visit-running-empty.png")

    await cancelButton(page).click()
    const dialog = page.getByRole("alertdialog")
    await expect(dialog).toBeVisible()
    // Names the visit's start time, which differs on every run.
    await dialog
      .locator('[data-slot="alert-dialog-description"]')
      .evaluate((el) => {
        el.textContent = el.textContent!.replace(/\d\d:\d\d/, "09:05")
      })
    await expect(page).toHaveScreenshot("visit-cancel-dialog.png")
    await dialog.getByRole("button", { name: "Zurück" }).click()
    await expect(dialog).toBeHidden()
    expect((await visit.get()).get("status")).toBe("open")

    await cancelButton(page).click()
    await dialog.getByRole("button", { name: "Besuch stornieren" }).click()
    await expect(page.getByRole("button", { name: "Weiter" })).toBeVisible({
      timeout: 15_000,
    })
    await expect(cancelButton(page)).toHaveCount(0)
    await expect(page.getByTestId("identity-strip")).toContainText("E2E Testuser")
    expect((await visit.get()).get("status")).toBe("cancelled")
  })

  test("recorded visit: cancelling is off and says why, Check Out is a tap away", async ({
    page,
    isMobile,
  }) => {
    await seedVisit(uid(), "E2E Testuser", { recorded: true })
    await signIn(page)
    await expect(cancelButton(page)).toHaveAttribute("aria-disabled", "true", {
      timeout: 15_000,
    })
    await page.mouse.move(0, 0)
    await expect(page).toHaveScreenshot("visit-running-recorded.png")

    // force: Playwright waits for an aria-disabled button to get enabled.
    if (isMobile) await cancelButton(page).tap({ force: true })
    else await cancelButton(page).hover({ force: true })
    await expect(page.getByRole("tooltip")).toBeVisible()
    await expect(page).toHaveScreenshot("visit-cancel-disabled-tooltip.png")
    await expect(page.getByRole("alertdialog")).toHaveCount(0)

    await page.getByRole("button", { name: /Zum Check Out/ }).click()
    await page.waitForURL("**/checkout")
  })

  test("the step indicator goes back always, forward as the step allows", async ({
    page,
  }) => {
    await seedVisit(uid(), "E2E Testuser", { recorded: true })
    await signIn(page)
    await expect(step(page, "Check Out")).toBeEnabled({ timeout: 15_000 })
    await expect(step(page, "Bezahlen")).toBeDisabled()

    await step(page, "Check Out").click()
    await page.waitForURL("**/checkout")
    await expect(step(page, "Bezahlen")).toBeDisabled()

    // From Bezahlen back to Material: the method is forgotten.
    await page.getByTestId("payment-option-rechnung").click()
    await expect(page.getByText("Zu bezahlen")).toBeVisible()
    await step(page, "Material").click()
    await page.waitForURL("**/visit")
    await step(page, "Check Out").click()
    await page.waitForURL("**/checkout")
    await expect(page.getByTestId("payment-option-rechnung")).toBeVisible()

    // Nothing leads away after the commit.
    await page.getByTestId("payment-option-rechnung").click()
    await page.getByRole("button", { name: "Auf Rechnung bezahlen" }).click()
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({
      timeout: 30_000,
    })
    for (const name of ["Besuch", "Material", "Check Out", "Bezahlen"]) {
      await expect(step(page, name)).toBeDisabled()
    }
  })
})

test("a guest who reopens the app gets their visit back", async ({ page }) => {
  await page.goto("/checkin")
  await page.getByTestId("checkin-seg-guest").click()
  const field = (label: string) =>
    page.locator(`label:has-text("${label}")`).first().locator("..").locator("input")
  await field("Vorname").fill("Gast")
  await field("Nachname").fill("Muster")
  await field("E-Mail").fill("gast@test.com")
  await page.locator("#terms-accept").click()
  await page.getByRole("button", { name: "Weiter" }).click()
  await page.waitForURL("**/visit")

  await page.goto("/")
  await expect(field("Vorname")).toHaveValue("Gast", { timeout: 15_000 })
  await expect(cancelButton(page)).toHaveCount(0)
  await page.getByRole("button", { name: "Material erfassen" }).click()
  await page.waitForURL("**/visit")
})
