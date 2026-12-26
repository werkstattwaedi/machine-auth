// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * "Online bezahlen" end to end (ADR-0056) against the real callables, with
 * Wallee faked in the functions emulator: leaving for its page, and every
 * way of coming back.
 */

import { test, expect } from "@playwright/test"
import {
  clearCheckoutsDeep,
  clearCollections,
  getAdminFirestore,
  openGuestSection,
  setFeatureFlags,
} from "./helpers"
import {
  arriveAtWallee,
  chooseOnline,
  donate,
  enableOnlinePayment,
  returnFromWallee,
  seedOpenBills,
  seedVisit,
  serverOffersOnlinePayment,
  setWalleeState,
  signIn,
} from "./online-payment"

// CI always runs on the fixtures; there it must not skip silently.
test.skip(
  !process.env.CI && !serverOffersOnlinePayment(),
  "the functions' local config doesn't offer wallee_web; run on the CI fixtures with OPERATIONS_CONFIG_DIR=/nonexistent",
)

const bill = async (id: string) =>
  (await getAdminFirestore().collection("bills").doc(id).get()).data()!
const checkout = async (id: string) =>
  (await getAdminFirestore().collection("checkouts").doc(id).get()).data()!
const attempts = async () =>
  (await getAdminFirestore().collection("testing_wallee").get()).docs.map((d) => d.data())

test.beforeEach(async ({ context }) => {
  await clearCollections("bills", "testing_wallee")
  await enableOnlinePayment(context)
})

test.afterEach(async () => {
  await clearCheckoutsDeep()
  await clearCollections("bills", "testing_wallee")
  await getAdminFirestore().doc("config/paymentImport").delete()
})

test.describe("The feature flag (ADR-0058)", () => {
  const uid = process.env.E2E_AUTH_USER_UID!

  test.afterEach(async () => {
    await setFeatureFlags({}, uid)
    await setFeatureFlags({})
  })

  test("off, a visit can't be paid online; one account can have it alone", async ({ page }) => {
    await signIn(page)
    await seedVisit()
    await page.goto("/checkout")
    // Starts on, so that its absence can't be a page still loading.
    const online = page.getByTestId("payment-option-wallee_web")
    await expect(online).toBeVisible({ timeout: 20_000 })

    await setFeatureFlags({ walleeWeb: false })
    await expect(online).toHaveCount(0)
    await expect(page.getByTestId("checkout-total")).toBeVisible()

    await setFeatureFlags({ walleeWeb: true }, uid)
    await chooseOnline(page)
    await arriveAtWallee(page)
  })

  test("off, an open bill can't be paid online; one account can be left out", async ({ page }) => {
    await signIn(page)
    await seedOpenBills()
    await page.goto("/account/bills")
    const online = page.getByRole("button", { name: /online bezahlen/i })
    await expect(online).toHaveCount(2, { timeout: 20_000 })

    await setFeatureFlags({ walleeWeb: false })
    await expect(online).toHaveCount(0)
    await setFeatureFlags({ walleeWeb: true })
    await expect(online).toHaveCount(2)

    await setFeatureFlags({ walleeWeb: false }, uid)
    await expect(online).toHaveCount(0)
    await expect(page.getByTestId("bills")).toBeVisible()
  })
})

test.describe("Paying a visit online", () => {
  test("a guest pays and gets the Quittung", async ({ page }) => {
    await clearCheckoutsDeep()
    await page.goto("/")
    await openGuestSection(page)
    const field = (label: string) =>
      page.locator(`label:has-text("${label}")`).first().locator("..").locator("input")
    await field("Vorname").fill("Max")
    await field("Nachname").fill("Muster")
    await field("E-Mail").fill("max@test.com")
    await page.locator("#terms-accept").click()
    await page.getByRole("button", { name: "Weiter" }).click()
    await page.getByRole("button", { name: "Zum Check Out" }).click()

    await chooseOnline(page)
    const transaction = await arriveAtWallee(page)
    const [visit] = (await getAdminFirestore().collection("checkouts").get()).docs
    // Nothing is paid by leaving, nor by coming back: only by Wallee's word.
    expect(visit.get("status")).toBe("open")

    await returnFromWallee(page, transaction, "FULFILL")
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId("payment-confirmation")).toContainText("max@test.com")

    const closed = await checkout(visit.id)
    expect(closed).toMatchObject({ status: "closed", paymentMethod: "wallee_web" })
    expect(closed.webAttempts).toBeUndefined()
    const settled = await bill(closed.billRef.id)
    expect(settled).toMatchObject({
      amount: closed.summary.totalPrice,
      paymentMethod: "wallee_web",
      document: "quittung",
      paidVia: "wallee_web",
      walleeTransactionId: Number(transaction),
    })
    expect(settled.paidAt).toBeTruthy()

    // A reload asks again and must find the same payment, not a new visit.
    await page.reload()
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({ timeout: 20_000 })
    expect((await getAdminFirestore().collection("bills").get()).size).toBe(1)
  })

  test("a failed payment can be retried, with the donation kept", async ({ page }) => {
    await signIn(page)
    const visitId = await seedVisit()
    await page.goto("/checkout")
    await donate(page, "4")
    await expect(page.getByTestId("checkout-total")).toContainText("25.00")
    await chooseOnline(page)
    const first = await arriveAtWallee(page)

    await returnFromWallee(page, first, "FAILED")
    await expect(page.getByTestId("web-payment-failed")).toBeVisible({ timeout: 20_000 })
    expect((await checkout(visitId)).status).toBe("open")

    // Back on step 3 the total still has the donation in it.
    await page.getByRole("button", { name: "Zurück" }).click()
    await expect(page.getByTestId("checkout-total")).toContainText("25.00")
    await chooseOnline(page)
    const second = await arriveAtWallee(page)
    expect(second).not.toBe(first)
    await returnFromWallee(page, second, "FAILED")

    // And from the result's own button.
    await page.getByRole("button", { name: "Nochmals versuchen" }).click()
    const third = await arriveAtWallee(page)
    expect((await attempts()).map((t) => t.amount)).toEqual([25, 25, 25])
    await returnFromWallee(page, third, "FULFILL")
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({ timeout: 20_000 })
    expect((await checkout(visitId)).summary).toMatchObject({ totalPrice: 25, tip: 4 })
  })

  test("the paid visit is left for the account, not for an empty checkout", async ({ page, isMobile }) => {
    await signIn(page)
    await seedVisit()
    await page.goto("/checkout")
    await chooseOnline(page)
    await returnFromWallee(page, await arriveAtWallee(page), "FULFILL")
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({ timeout: 20_000 })

    const staysInAccount = async () => {
      await expect(page.getByTestId("bills")).toBeVisible()
      // The page used to take the person back right after they arrived.
      await page.waitForTimeout(500)
      await expect(page).toHaveURL(/\/account\/bills$/)
      await expect(page.getByText("Kein offener Besuch")).toBeHidden()
    }
    await page.getByRole("button", { name: "Mein Konto" }).click()
    await staysInAccount()

    // Back shows the same payment again; the menu is the other way out.
    await page.goBack()
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({ timeout: 20_000 })
    await page.getByTestId("app-menu-trigger").click()
    await page.getByRole(isMobile ? "link" : "menuitem", { name: "Rechnungen" }).click()
    await staysInAccount()
  })

  test("an unfinished payment goes on where it was", async ({ page }) => {
    await signIn(page)
    await seedVisit()
    await page.goto("/checkout")
    await chooseOnline(page)
    const transaction = await arriveAtWallee(page)
    // Left Wallee's page without a result; the visit is as before.
    await page.goto("/checkout")
    await expect(page.getByTestId("checkout-total")).toContainText("21.00", { timeout: 15_000 })
    await chooseOnline(page)
    expect(await arriveAtWallee(page)).toBe(transaction)
  })

  test("a payment still being confirmed is not offered again", async ({ page }) => {
    // The page watches for 20 s before it says so.
    test.setTimeout(75_000)
    await signIn(page)
    const visitId = await seedVisit()
    await page.goto("/checkout")
    await chooseOnline(page)
    const transaction = await arriveAtWallee(page)

    await returnFromWallee(page, transaction, "AUTHORIZED")
    await expect(page.getByTestId("web-payment-checking")).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId("web-payment-pending")).toBeVisible({ timeout: 35_000 })
    await expect(page.getByRole("button", { name: "Nochmals versuchen" })).toHaveCount(0)
    expect((await checkout(visitId)).status).toBe("open")

    await setWalleeState(transaction, "FULFILL")
    await page.getByRole("button", { name: "Nochmals prüfen" }).click()
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({ timeout: 20_000 })
    expect((await checkout(visitId)).status).toBe("closed")
  })
})

test.describe("Paying an open bill online", () => {
  test("an older bill is paid, a newer one can't be yet", async ({ page }) => {
    await signIn(page)
    const { older, newer } = await seedOpenBills()
    await page.goto("/account/bills")
    const pay = (reference: string) =>
      page.getByRole("button", { name: `${reference} online bezahlen` })
    await expect(pay("RE-250001")).toBeEnabled({ timeout: 15_000 })

    // Newer than the last bank import: maybe already paid by bank. A tap
    // says why, and starts nothing.
    const tooNew = pay("RE-250002")
    await expect(tooNew).toHaveAttribute("aria-disabled", "true")
    await tooNew.click({ force: true })
    await expect(page.getByRole("tooltip")).toBeVisible()
    expect(await attempts()).toHaveLength(0)
    expect((await bill(newer)).webAttempts).toBeUndefined()

    await pay("RE-250001").click()
    const failed = await arriveAtWallee(page)
    await returnFromWallee(page, failed, "FAILED")
    await expect(pay("RE-250001")).toBeEnabled({ timeout: 20_000 })
    expect((await bill(older)).paidAt).toBeNull()

    await pay("RE-250001").click()
    const paid = await arriveAtWallee(page)
    await returnFromWallee(page, paid, "FULFILL")
    await expect(page.getByTestId("bills").getByText(/^Bezahlt/)).toBeVisible({ timeout: 20_000 })
    await expect(pay("RE-250001")).toHaveCount(0)
    // What was committed stays (ADR-0052); only the payment is added.
    expect(await bill(older)).toMatchObject({
      paidVia: "wallee_web",
      walleeTransactionId: Number(paid),
      paymentMethod: "rechnung",
      document: "rechnung",
    })
    expect((await bill(newer)).paidAt).toBeNull()
  })
})

test.describe("Coming back in a browser that didn't start the payment", () => {
  for (const [name, address] of [
    ["visit", "/checkout?payment=return"],
    ["bill", "/account/bills?paid=e2eOnlineOlder"],
  ] as const) {
    test(`${name}: says so, and claims nothing`, async ({ page }) => {
      await page.goto(address)
      await expect(page.getByTestId("payment-elsewhere")).toBeVisible({ timeout: 20_000 })
      await expect(page.getByTestId("payment-confirmation")).toHaveCount(0)
    })
  }
})
