// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Connecting Claude (ADR-0055), against the real functions.
// This spec holds the refusals; the whole way is in mcp-journey.spec.ts.

import { test, expect } from "@playwright/test"
import {
  clearCollections,
  getAdminAuth,
  getAdminFirestore,
  signInWithEmailCode,
} from "./helpers"
import { ADMIN_EMAIL, ADMIN_UID } from "./global-setup"
import { awaitCallback, chooseGoogleAccount, ClaudeCode, enterEmailCode } from "./mcp-client"

test.describe("Connecting Claude", () => {
  test.beforeEach(async () => {
    await clearCollections("loginCodes", "mcpAuthRequests", "mcpGrants", "mcpTokens")
  })

  test.afterAll(async () => {
    // Other specs expect the admin without a Google sign-in.
    await getAdminAuth()
      .updateUser(ADMIN_UID, { providersToUnlink: ["google.com"] })
      .catch(() => undefined)
    await clearCollections("mcpAuthRequests", "mcpAuthCodes", "mcpGrants", "mcpTokens")
  })

  test("another Google account can't approve and is not linked", async ({ page }) => {
    await signInWithEmailCode(page, ADMIN_EMAIL)
    await page.goto(await new ClaudeCode().signInUrl())
    await page.getByRole("button", { name: "Verbinden" }).click()
    await chooseGoogleAccount(page, "someone-else@example.ch")
    await expect(page.getByText("Adresse deines OWW-Kontos")).toBeVisible()
    await expect(page).toHaveURL(/\/connect\//)
    expect((await getAdminFirestore().collection("mcpGrants").get()).size).toBe(0)
    const admin = await getAdminAuth().getUser(ADMIN_UID)
    expect(admin.providerData.map((p) => p.email)).not.toContain("someone-else@example.ch")
  })

  test("a refused request goes back to the app and can't be answered again", async ({ page }) => {
    await signInWithEmailCode(page, ADMIN_EMAIL)
    const callback = await awaitCallback(page)
    await page.goto(await new ClaudeCode().signInUrl())
    await expect(page.getByRole("heading", { name: "Claude Code verbinden" })).toBeVisible()
    await expect(page.getByText("Erfolgreich angemeldet")).toHaveCount(0, { timeout: 10_000 })
    await expect(page.getByRole("main")).toHaveScreenshot("mcp-connect.png", {
      // Names the emulator's port.
      mask: [page.getByRole("definition").filter({ hasText: /· localhost:/ })],
      maxDiffPixelRatio: 0.01,
    })
    const approval = page.url()
    await page.getByRole("button", { name: "Ablehnen" }).click()
    expect((await callback()).searchParams.get("error")).toBe("access_denied")

    await page.goto(approval)
    await expect(page.getByRole("heading", { name: /nicht mehr gültig/ })).toBeVisible()
    await expect(page.getByRole("button", { name: "Verbinden" })).toHaveCount(0)
  })

  test("the magic link of a sign-in leads to the page it started from", async ({
    page,
    context,
  }) => {
    await page.goto("/connect/some-request")
    await page.waitForURL(/\/login/)
    const { docId } = await enterEmailCode(page)
    const mailTab = await context.newPage()
    await mailTab.goto(`/login/verify?token=${docId}`)
    await mailTab.waitForURL((url) => url.pathname === "/connect/some-request")
  })

  test("the sign-in never leads to another website", async ({ page }) => {
    await page.goto("/login?redirect=//evil.example/x")
    const { code } = await enterEmailCode(page)
    await page.getByTestId("login-code-input").fill(code)
    await page.getByTestId("login-code-submit").click()
    await page.waitForURL((url) => url.pathname.startsWith("/users"))
  })
})
