// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Signing in and connecting Claude (ADR-0055), against the real functions.
// This spec holds the refusals; the whole way is in mcp-journey.spec.ts.

import { test, expect, type Page } from "@playwright/test"
import {
  chooseGoogleAccount,
  clearMcp,
  getAdminAuth,
  getAdminFirestore,
  signInWithGoogle,
} from "./helpers"
import { ADMIN_EMAIL, ADMIN_UID, NON_ADMIN_EMAIL } from "./global-setup"
import { awaitCallback, ClaudeCode } from "./mcp-client"

test.beforeEach(clearMcp)
test.afterAll(clearMcp)

test.describe("Signing in", () => {
  test("a stranger is turned away, and no account is left behind", async ({ page }) => {
    await page.goto("/")
    await expect(page.getByRole("button", { name: "Mit Google anmelden" })).toBeVisible()
    await expect(page).toHaveScreenshot("mcp-login.png", { maxDiffPixelRatio: 0.01 })
    await signInWithGoogle(page, "stranger@example.ch")
    await expect(page.getByRole("alert")).toBeVisible()
    await expect(page).toHaveURL(/\/login/)
    await expect(getAdminAuth().getUserByEmail("stranger@example.ch")).rejects.toMatchObject({
      code: "auth/user-not-found",
    })
    // And can still pick the right one.
    await chooseGoogleAccount(page, "Mit Google anmelden", ADMIN_EMAIL)
    await expect(page.getByRole("heading", { name: "Verbundene Apps" })).toBeVisible()
  })

  test("a member without the admin role comes to an end, not a loop", async ({ page }) => {
    await page.goto(await new ClaudeCode().signInUrl())
    await signInWithGoogle(page, NON_ADMIN_EMAIL)
    await expect(page.getByRole("heading", { name: "Kein Admin-Zugriff" })).toBeVisible()
    await expect(page).toHaveURL(/\/connect\//)
    await page.getByRole("button", { name: "Abmelden" }).click()
    await page.waitForURL((url) => url.pathname === "/login")
  })

  test("the sign-in never leads to another website", async ({ page }) => {
    await page.goto("/login?redirect=//evil.example/x")
    await signInWithGoogle(page, ADMIN_EMAIL)
    await page.waitForURL((url) => url.pathname === "/connections")
  })
})

test.describe("Connecting Claude", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await signInWithGoogle(page, ADMIN_EMAIL)
    await expect(page.getByRole("heading", { name: "Verbundene Apps" })).toBeVisible()
  })

  /** Makes the sign-in too old to approve with; the server allows 5 minutes. */
  async function openWithOldSignIn(page: Page) {
    await page.goto(await new ClaudeCode().signInUrl())
    // The page can't be made to wait, so the server's answer is played.
    let refused = false
    await page.route("**/authCall", async (route) => {
      const call = route.request().postDataJSON()
      if (refused || call?.data.method !== "mcpApproveAuthRequest") return route.fallback()
      refused = true
      await route.fulfill({
        status: 403,
        headers: { "Access-Control-Allow-Origin": "*" },
        json: {
          error: {
            status: "PERMISSION_DENIED",
            message: "old",
            details: { reason: "google-sign-in-required" },
          },
        },
      })
    })
  }

  test("another Google account can't confirm and is not linked", async ({ page }) => {
    await openWithOldSignIn(page)
    await page.getByRole("button", { name: "Verbinden" }).click()
    await chooseGoogleAccount(page, "Mit Google bestätigen", "someone-else@example.ch")
    await expect(page.getByText("Adresse deines OWW-Kontos")).toBeVisible()
    await expect(page).toHaveURL(/\/connect\//)
    expect((await getAdminFirestore().collection("mcpGrants").get()).size).toBe(0)
    const admin = await getAdminAuth().getUser(ADMIN_UID)
    expect(admin.providerData.map((p) => p.email)).not.toContain("someone-else@example.ch")
    // That none is created either is the backend's part (the SDK sends
    // autoCreate: false), which the emulator ignores.
  })

  test("after a while it takes Google once more", async ({ page }) => {
    const callback = await awaitCallback(page)
    await openWithOldSignIn(page)
    await page.getByRole("button", { name: "Verbinden" }).click()
    await chooseGoogleAccount(page, "Mit Google bestätigen", ADMIN_EMAIL)
    expect((await callback()).searchParams.get("code")).toBeTruthy()
  })

  test("a refused request goes back to the app and can't be answered again", async ({ page }) => {
    const callback = await awaitCallback(page)
    await page.goto(await new ClaudeCode().signInUrl())
    await expect(page.getByRole("heading", { name: "Claude Code verbinden" })).toBeVisible()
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
})

test.describe("One address for the app and the server", () => {
  test("the app's pages can't be framed and run only their own scripts", async ({ request }) => {
    for (const path of ["/", "/connect/some-request", "/queries/x"]) {
      const res = await request.get(path)
      expect(res.headers()["content-type"], path).toContain("text/html")
      expect(res.headers()["x-frame-options"]).toBe("DENY")
      const policy = res.headers()["content-security-policy"]
      expect(policy).toContain("default-src 'none'")
      expect(policy).toContain("frame-ancestors 'none'")
      expect(policy).toContain("script-src 'self' https://apis.google.com;")
      expect(await res.text()).toContain('<div id="root">')
    }
    expect((await request.get("/version.json")).ok()).toBe(true)
  })

  test("only the app may frame the shell for Claude's pages", async ({ request }) => {
    const res = await request.get("/frame.html")
    expect(res.headers()["x-frame-options"]).toBe("SAMEORIGIN")
    expect(res.headers()["content-security-policy"]).toBe(
      "sandbox allow-scripts; frame-ancestors 'self'",
    )
    // Carried by the file itself, so no header can go missing.
    expect(await res.text()).toContain("default-src 'none'; script-src 'unsafe-inline'")
  })

  test("the server's paths never answer with the app", async ({ request }) => {
    for (const path of [
      "/mcp",
      "/mcp/",
      "/oauth/authorize",
      "/oauth/unknown",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/unknown",
    ]) {
      const res = await request.get(path)
      expect(await res.text(), path).not.toContain('<div id="root">')
      expect(res.headers()["cache-control"], path).toBe("no-store")
    }
  })
})
