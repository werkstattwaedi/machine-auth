// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test, expect } from "@playwright/test"
import {
  clearCheckoutsDeep,
  clearCollections,
  getAdminFirestore,
  getBillDocs,
  getCheckoutDocs,
  seedOpenCheckoutWithMembership,
  waitForLoginCode,
} from "./helpers"
import { AUTH_USER_EMAIL, AUTH_USER_ID } from "./global-setup"

test.beforeEach(async () => {
  // loginCodes clearing resets the per-email 60 s rate limit between runs.
  await clearCollections("checkouts", "loginCodes")
})

test.describe("Authenticated checkout", () => {
  test("email link sign-in and checkout with pre-filled person", async ({
    page,
  }) => {
    // The old identity-hint link on /checkin is gone (the check-in page now
    // embeds sign-in itself — covered by checkin-screenshots/signup specs);
    // this test exercises the standalone /login page flow directly.
    await page.goto("/login?redirect=/")

    // ── Login page: email + code flow ──
    await page.getByTestId("login-email-input").fill(AUTH_USER_EMAIL)
    await page.getByTestId("login-email-submit").click()
    await expect(page.getByTestId("login-code-stage")).toBeVisible({
      timeout: 5000,
    })

    // ── Read the code from Firestore (emulator writes debugCode) ──
    const entry = await waitForLoginCode(AUTH_USER_EMAIL)
    expect(entry).toBeTruthy()

    await page.getByTestId("login-code-input").fill(entry!.code)
    await page.getByTestId("login-code-submit").click()

    // Post-login the redirect target is either the stored `redirect=/` (home)
    // or `/visit` (default landing). Accept any non-login URL.
    await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
      timeout: 10_000,
    })

    // Navigate to the checkout page — the logged-in user's identity renders
    // as a compact strip (full name), not an editable card. (The header also
    // shows the name, so scope to the strip to avoid a strict-mode match.)
    await page.goto("/")
    await expect(page.getByTestId("identity-strip")).toContainText(
      "E2E Testuser",
      { timeout: 10_000 },
    )

    // "Weiter" should be enabled (pre-filled user)
    await expect(
      page.getByRole("button", { name: "Weiter" }),
    ).toBeEnabled({ timeout: 5000 })

    // No terms checkbox for authenticated users
    await expect(page.locator("#terms-accept")).not.toBeVisible()

    // ── Proceed through checkout ──
    await page.getByRole("button", { name: "Weiter" }).click()
    await expect(page.getByText("Werkstätten wählen")).toBeVisible()

    await page.getByRole("button", { name: "Zum Check Out" }).click()
    await expect(page.getByText("Dein Besuch")).toBeVisible()

    // Everyone on Reguläre Nutzung: Nutzungsgebühren starts collapsed
    // (CHK-31, #605); open it. The display name also renders in the page
    // header (account-menu trigger), so scope the assertion to the section
    // detail to avoid strict-mode dupes.
    const usageFees = page.getByRole("button", { name: /Nutzungsgebühren/ })
    await expect(usageFees).toHaveAttribute("aria-expanded", "false")
    await usageFees.click()
    await expect(
      page.locator("#nutzung-detail").getByText("E2E Testuser", { exact: true }),
    ).toBeVisible()

    // ── Step 3 → 4: choose the QR-Rechnung card, then commit it ──
    await page.getByTestId("payment-option-rechnung").click()
    await expect(page.getByText("Zu bezahlen")).toBeVisible()
    await page.getByRole("button", { name: "Auf Rechnung bezahlen" }).click()

    // ── Confirmation inline; signed in, "Mein Konto" leads on ──
    await expect(page.getByTestId("payment-confirmation")).toBeVisible({
      timeout: 30_000,
    })
    await expect(page.getByRole("button", { name: "Mein Konto" })).toBeVisible()

    // ── Verify Firestore: checkout has userId as DocumentReference,
    //    and the linked bill carries the ack stamp. ──
    await expect
      .poll(
        async () => {
          const docs = await getBillDocs()
          const b = docs[0] as Record<string, unknown> | undefined
          return b?.paymentMethodConfirmationSource
        },
        { timeout: 10_000 },
      )
      .toBe("user")

    const checkouts = await getCheckoutDocs()
    expect(checkouts.length).toBeGreaterThanOrEqual(1)

    const checkout = checkouts[0] as Record<string, unknown>
    expect(checkout.status).toBe("closed")
    expect(checkout.paymentMethod).toBe("rechnung")

    const bills = await getBillDocs()
    expect(bills.length).toBeGreaterThanOrEqual(1)
    const bill = bills[0] as Record<string, unknown>
    expect(bill.paymentMethodConfirmationTime).toBeDefined()
    expect(bill.paymentMethodConfirmationSource).toBe("user")

    // userId should be a DocumentReference (has path property)
    const userIdRef = checkout.userId as { path: string }
    expect(userIdRef.path).toContain("users/")

    await page.getByRole("button", { name: "Mein Konto" }).click()
    await expect(page).toHaveURL(/\/account\/bills$/)
    await expect(page.getByTestId("bills")).toBeVisible()
  })

  // Regression for #361 (header identity must reach the bills page) and
  // the "Kontobereich sichtbar machen" handoff: the header identity is now a
  // menu trigger whose entries name the member-area destinations.
  test("wizard header account menu names and reaches the member area", async ({
    page,
    isMobile,
  }) => {
    // ── Sign in via email + code ──
    await page.goto("/login")
    await page.getByTestId("login-email-input").fill(AUTH_USER_EMAIL)
    await page.getByTestId("login-email-submit").click()
    await expect(page.getByTestId("login-code-stage")).toBeVisible({
      timeout: 5000,
    })
    const entry = await waitForLoginCode(AUTH_USER_EMAIL)
    expect(entry).toBeTruthy()
    await page.getByTestId("login-code-input").fill(entry!.code)
    await page.getByTestId("login-code-submit").click()
    await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
      timeout: 10_000,
    })

    // ── Land on the wizard header (checkin) where the account menu renders ──
    await page.goto("/checkin")
    const trigger = page.getByTestId("app-menu-trigger")
    await expect(trigger).toBeVisible({ timeout: 10_000 })

    if (isMobile) {
      // Mobile (#729): one menu top right — a sheet in the sidebar's order.
      await expect(trigger).toHaveAccessibleName("Menü")
      await trigger.click()
      const sheet = page.getByTestId("app-menu-sheet")
      await expect(sheet).toBeVisible()
      await expect(sheet).toContainText(AUTH_USER_EMAIL)
      await expect(sheet.getByRole("link", { name: "Profil" })).toHaveAttribute(
        "href",
        "/account/profile",
      )
      await expect(sheet.getByRole("button", { name: "Abmelden" })).toBeVisible()
      await sheet.getByRole("link", { name: "Rechnungen" }).click()
      await page.waitForURL("**/account/bills", { timeout: 10_000 })
      await expect(sheet).not.toBeVisible()
      return
    }

    await expect(trigger).toHaveAccessibleName("Konto-Menü")
    await expect(trigger).toHaveAttribute("aria-haspopup", "menu")

    // Open the menu: header shows who is signed in, entries name the targets.
    await trigger.click()
    const menu = page.getByRole("menu")
    await expect(menu).toBeVisible()
    await expect(menu).toContainText(AUTH_USER_EMAIL)
    await expect(page.getByRole("menuitem", { name: "Profil" })).toHaveAttribute(
      "href",
      "/account/profile",
    )
    const billsItem = page.getByRole("menuitem", { name: "Rechnungen" })
    await expect(billsItem).toHaveAttribute("href", "/account/bills")
    await expect(
      page.getByRole("menuitem", { name: "Mitgliedschaft" }),
    ).toHaveAttribute("href", "/account/membership")
    await expect(page.getByRole("menuitem", { name: "Abmelden" })).toBeVisible()

    // Escape closes without navigating.
    await page.keyboard.press("Escape")
    await expect(menu).not.toBeVisible()
    expect(new URL(page.url()).pathname).toBe("/checkin")

    // Selecting the bills entry lands on the bills page.
    await trigger.click()
    await billsItem.click()
    await page.waitForURL("**/account/bills", { timeout: 10_000 })
    expect(new URL(page.url()).pathname).toBe("/account/bills")

    // The member area carries the same menu (#729): the destinations plus
    // Abmelden, which signs out to the public check-in.
    await trigger.click()
    await expect(page.getByRole("menuitem", { name: "Mitgliedschaft" })).toBeVisible()
    await page.getByRole("menuitem", { name: "Abmelden" }).click()
    await page.waitForURL("**/checkin", { timeout: 10_000 })
  })

  // CHK-60: where "/" leads with an open checkout, by its day. The earlier
  // day also guards #387, where the dispatcher read the open-checkout query
  // as "loaded, empty" for one render and forwarded to /checkin. /checkin
  // sends such a visit on to /checkout itself, so the end of the trip looks
  // the same either way: only never passing /checkin tells them apart.
  test("root dispatcher picks up an open checkout by its day", async ({
    page,
  }) => {
    // ── Sign in via email + code ──
    await page.goto("/login")
    await page.getByTestId("login-email-input").fill(AUTH_USER_EMAIL)
    await page.getByTestId("login-email-submit").click()
    await expect(page.getByTestId("login-code-stage")).toBeVisible({
      timeout: 5000,
    })
    const entry = await waitForLoginCode(AUTH_USER_EMAIL)
    expect(entry).toBeTruthy()
    await page.getByTestId("login-code-input").fill(entry!.code)
    await page.getByTestId("login-code-submit").click()
    await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
      timeout: 10_000,
    })

    // Seed an open, same-day checkout owned by the signed-in user.
    await seedOpenCheckoutWithMembership(AUTH_USER_ID)

    await page.goto("/")
    await expect(page.getByTestId("cancel-visit")).toBeVisible({
      timeout: 10_000,
    })
    expect(new URL(page.url()).pathname).toBe("/checkin")

    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000)
    const [open] = (
      await getAdminFirestore().collection("checkouts").get()
    ).docs
    await open.ref.update({ created: twoDaysAgo })
    const passed: string[] = []
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) passed.push(new URL(frame.url()).pathname)
    })
    await page.goto("/")
    await page.waitForURL("**/checkout", { timeout: 10_000 })
    expect(passed).toContain("/")
    expect(passed).not.toContain("/checkin")

    await clearCheckoutsDeep()
  })
})
