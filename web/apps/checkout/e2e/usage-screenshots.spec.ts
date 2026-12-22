// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test, expect, type Page } from "@playwright/test"
import {
  clearCollections,
  seedUsageBills,
  waitForLoginCode,
} from "./helpers"
import { AUTH_USER_EMAIL } from "./global-setup"

/** Sign in as the seeded auth user via the 6-digit code flow. */
async function signIn(page: Page) {
  await clearCollections("loginCodes")
  await page.goto("/login")
  await page.getByTestId("login-email-input").fill(AUTH_USER_EMAIL)
  await page.getByTestId("login-email-submit").click()
  await expect(page.getByTestId("login-code-stage")).toBeVisible({ timeout: 5000 })

  const entry = await waitForLoginCode(AUTH_USER_EMAIL)
  expect(entry).toBeTruthy()
  await page.getByTestId("login-code-input").fill(entry!.code)
  await page.getByTestId("login-code-submit").click()
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 10_000,
  })
}

test.describe("Bills page screenshots", () => {
  test("Sammelrechnung with its Belege, open and paid bills", async ({
    page,
  }) => {
    await signIn(page)
    const uid = process.env.E2E_AUTH_USER_UID!
    await seedUsageBills(uid)

    await page.goto("/account/bills")
    await expect(
      page.getByRole("heading", { name: "Rechnungen" }),
    ).toBeVisible({ timeout: 10_000 })

    // Regression net for issue #215: a clipped download button on the phone.
    // Open, paid and the Sammelrechnung, plus the waiting Beleg.
    const downloads = page.getByRole("button", { name: "PDF herunterladen" })
    await expect(downloads).toHaveCount(4)
    await page.getByTestId("bills").getByRole("button", { name: /Sammelrechnung/ }).click()
    await expect(downloads).toHaveCount(6)

    await expect(page).toHaveScreenshot("usage-invoices.png", {
      fullPage: true,
      // The year's total and the next run's date move with the clock.
      mask: [page.getByText(/gesamt$/).locator(".."), page.getByText(/^1\. \p{L}+$/u)],
    })
  })
})
