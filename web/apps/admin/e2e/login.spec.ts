// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test, expect, type Page } from "@playwright/test"
import {
  clearCollections,
  getAdminAuth,
  signInWithEmailCode,
  waitForLoginCode,
} from "./helpers"
import { ADMIN_EMAIL, ADMIN_UID, NON_ADMIN_EMAIL } from "./global-setup"

async function requestCode(page: Page) {
  await page.getByTestId("login-email-input").fill(ADMIN_EMAIL)
  await page.getByTestId("login-email-submit").click()
  await page.getByTestId("login-code-stage").waitFor({ state: "visible" })
  const entry = await waitForLoginCode(ADMIN_EMAIL)
  if (!entry) throw new Error("No login code appeared")
  return entry
}

test.describe("Admin login flow", () => {
  test.beforeEach(async () => {
    // Reset prior code requests so the per-email rate limit doesn't reject
    // back-to-back specs and so each test reads its own freshly-issued code.
    await clearCollections("loginCodes")
  })

  test("admin signs in and lands on /users", async ({ page }) => {
    await signInWithEmailCode(page, ADMIN_EMAIL)

    await page.waitForURL((url) => url.pathname.startsWith("/users"), {
      timeout: 10_000,
    })
    // Page header on the user list.
    await expect(page.getByRole("heading", { name: "Personen" })).toBeVisible()
  })

  test("non-admin signed-in user sees a terminal no-access state, not a redirect loop", async ({
    page,
  }) => {
    await signInWithEmailCode(page, NON_ADMIN_EMAIL)

    // Regression for #558: a signed-in non-admin used to ping-pong between
    // the admin gate and /login forever with no message. The gate now renders
    // a terminal "Kein Admin-Zugriff" state on the protected route instead of
    // bouncing to /login.
    await expect(
      page.getByRole("heading", { name: "Kein Admin-Zugriff" }),
    ).toBeVisible({ timeout: 10_000 })
    // The loop is broken: the URL settles on the protected route, never /login.
    expect(new URL(page.url()).pathname).not.toBe("/login")

    // The stranded user can actually leave via the sign-out affordance.
    await page.getByRole("button", { name: "Abmelden" }).click()
    await page.waitForURL((url) => url.pathname.startsWith("/login"), {
      timeout: 10_000,
    })
  })
  test("the magic link of a sign-in leads to the page it started from", async ({
    page,
    context,
  }) => {
    await page.goto("/invoices")
    await page.waitForURL(/\/login/)
    const { docId } = await requestCode(page)
    const mailTab = await context.newPage()
    await mailTab.goto(`/login/verify?token=${docId}`)
    await mailTab.waitForURL((url) => url.pathname === "/invoices")
  })

  test("the sign-in never leads to another website", async ({ page }) => {
    await page.goto("/login?redirect=//evil.example/x")
    const { code } = await requestCode(page)
    await page.getByTestId("login-code-input").fill(code)
    await page.getByTestId("login-code-submit").click()
    await page.waitForURL((url) => url.pathname.startsWith("/users"))
  })

  test("linking Google survives a sign-in by magic link, too", async ({ page, context }) => {
    await page.goto("/link-account?start=1")
    await page.waitForURL(/\/login/)
    const { docId } = await requestCode(page)
    const mailTab = await context.newPage()
    await mailTab.goto(`/login/verify?token=${docId}`)
    await mailTab.waitForURL((url) => url.pathname === "/link-account")
    await expect(mailTab.getByRole("button", { name: "Mit Google verknüpfen" })).toBeVisible()
  })

  // The MCP app sends here whoever it can't sign in with Google yet (ADR-0055).
  test("linking Google can be asked for, and survives the sign-in", async ({ page }) => {
    // From before only the same address could be linked. It must not block that.
    await getAdminAuth().updateUser(ADMIN_UID, {
      providerToLink: { providerId: "google.com", uid: "earlier", email: "private@example.ch" },
    })
    await page.goto("/link-account?start=1")
    await page.waitForURL(/\/login/)
    const { code } = await requestCode(page)
    await page.getByTestId("login-code-input").fill(code)
    await page.getByTestId("login-code-submit").click()
    await page.waitForURL((url) => url.pathname === "/link-account")
    const linkAs = async (email: string) => {
      const [popup] = await Promise.all([
        page.waitForEvent("popup"),
        page.getByRole("button", { name: "Mit Google verknüpfen" }).click(),
      ])
      await popup.waitForLoadState("load")
      await popup.locator(".js-new-account").click()
      await popup.locator("#email-input").fill(email)
      await popup.locator("#sign-in").click()
    }
    const linked = async () =>
      (await getAdminAuth().getUser(ADMIN_UID)).providerData.map((p) => p.email)
    try {
      await linkAs("someone-else@example.ch")
      await expect(page.getByText("Verknüpfung fehlgeschlagen")).toBeVisible()
      expect(await linked()).not.toContain("someone-else@example.ch")
      await linkAs(ADMIN_EMAIL)
      await page.waitForURL((url) => url.pathname.startsWith("/users"))
      expect(await linked()).toEqual([ADMIN_EMAIL])
    } finally {
      // Other specs expect the admin without a Google sign-in.
      await getAdminAuth()
        .updateUser(ADMIN_UID, { providersToUnlink: ["google.com"] })
        .catch(() => undefined)
    }
  })
})
