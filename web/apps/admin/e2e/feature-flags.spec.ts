// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Feature flags (ADR-0058) through the real callables: on for one person,
// then for everyone.

import { expect, test } from "@playwright/test"
import { ADMIN_EMAIL, GRANT_TARGET_USER_ID } from "./global-setup"
import { clearCollections, getAdminFirestore, signInWithEmailCode } from "./helpers"

test("switches a flag for one person, then for everyone", async ({ page }) => {
  const db = getAdminFirestore()
  const user = db.collection("users").doc(GRANT_TARGET_USER_ID)
  const flags = db.doc("config/flags")
  await flags.delete()
  await clearCollections("loginCodes")

  await signInWithEmailCode(page, ADMIN_EMAIL)
  await page.waitForURL((url) => url.pathname.startsWith("/users"))

  await page.goto(`/users/${GRANT_TARGET_USER_ID}?tab=profile`)
  const select = page.getByRole("combobox", { name: "Online bezahlen" })
  await expect(select).toHaveText("Wie alle (aus)")
  await select.click()
  await page.getByRole("option", { name: "Ein", exact: true }).click()
  await expect(select).toHaveText("Ein")
  await expect.poll(async () => (await user.get()).get("featureFlags")).toEqual({ walleeWeb: true })
  expect((await flags.get()).exists).toBe(false)

  await page.goto("/versions")
  await page.getByRole("link", { name: "Feature-Flags" }).click()
  const everyone = page.getByRole("switch", { name: "Für alle" })
  await expect(everyone).not.toBeChecked()
  // The person with their own value is listed, and links to where it's set.
  await expect(page.getByRole("listitem").filter({ hasText: "ein" })).toHaveCount(1)

  await everyone.click()
  await page.getByRole("button", { name: "Einschalten" }).click()
  await expect(everyone).toBeChecked()
  expect((await flags.get()).get("values")).toEqual({ walleeWeb: true })

  await page.getByRole("listitem").getByRole("link").click()
  await select.click()
  await page.getByRole("option", { name: "Wie alle (ein)" }).click()
  await expect.poll(async () => (await user.get()).get("featureFlags")).toBeUndefined()
})
