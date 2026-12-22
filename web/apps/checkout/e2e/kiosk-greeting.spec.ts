// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The kiosk's greeting screen (#872): what follows a badge tap, up to the
 * visit it starts. Its text and picture come from the server; which one is
 * chosen is tested there.
 */

import { test, expect, type Page } from "@playwright/test"
import { readFileSync } from "fs"
import path from "path"
import { fileURLToPath } from "url"
import type { KioskGreeting } from "@oww/shared"
import {
  clearCheckoutsDeep,
  E2E_PORTS,
  fakeNfcTap,
  getAdminFirestore,
  getCheckoutDocs,
  greetingWall,
  installFakeKioskBridge,
  KIOSK_DESKTOP_ONLY,
  resetBadge,
} from "./helpers"
import {
  NFC_TAG_UID,
  NFC_TAG_UID_2,
  NFC_USER_ID,
  NFC_USER_ID_2,
  UNASSIGNED_TAG_UID,
} from "./global-setup"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ARRIVES = { timeout: 15_000 }
/** The longest countdown, and the ways there and back. */
const STARTED = { timeout: 15_000 }

const taps = (): {
  picc: string
  cmac: string
  picc2: string
  cmac2: string
  piccUnassigned: string
  cmacUnassigned: string
} =>
  JSON.parse(readFileSync(path.resolve(__dirname, ".e2e-data.json"), "utf-8"))

/** First badge on an empty start screen, like a real tap. */
async function tap(page: Page) {
  const { picc, cmac } = taps()
  await page.goto("/checkin?kiosk")
  await expect(page.getByTestId("nfc-affordance")).toBeVisible()
  await fakeNfcTap(page, picc, cmac)
}

const button = (page: Page, name: string) =>
  greetingWall(page).getByRole("button", { name, exact: true })
const startScreen = (page: Page) => page.getByTestId("checkin-seg-account")
const resets = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem("fakeBridgeResets"))

async function openVisits(userId: string) {
  const db = getAdminFirestore()
  const snap = await db
    .collection("checkouts")
    .where("userId", "==", db.doc(`users/${userId}`))
    .where("status", "==", "open")
    .get()
  return snap.docs.map((d) => d.data())
}

test.beforeEach(async ({ page, isMobile }) => {
  test.skip(isMobile, KIOSK_DESKTOP_ONLY)
  await clearCheckoutsDeep()
  await Promise.all([NFC_TAG_UID, NFC_TAG_UID_2].map((uid) => resetBadge(uid)))
  // The badge purchase specs sell it.
  await getAdminFirestore().doc(`tokens/${UNASSIGNED_TAG_UID}`).delete()
  await installFakeKioskBridge(page)
})
test.afterEach(() => clearCheckoutsDeep())

test("tap, hands off: the visit starts and the start screen confirms it", async ({
  page,
}) => {
  await tap(page)
  await expect(greetingWall(page)).toContainText("NFC", ARRIVES)
  await expect(button(page, "Besuch starten")).toHaveAttribute(
    "data-countdown",
    "running",
  )

  await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
  await expect(startScreen(page)).toBeVisible()
  await expect(page).not.toHaveURL(/started=/)
  expect(await resets(page)).toBe("1")

  const open = await openVisits(NFC_USER_ID)
  expect(open).toHaveLength(1)
  expect(open[0].usageType).toBe("regular")
  expect(open[0].persons).toHaveLength(1)
})

test("a click anywhere stops the countdown for good", async ({ page }) => {
  await tap(page)
  await expect(greetingWall(page)).toBeVisible(ARRIVES)
  await page.mouse.click(400, 300)
  await expect(button(page, "Besuch starten")).not.toHaveAttribute(
    "data-countdown",
    "running",
  )
  await page.waitForTimeout(9_500)
  expect(await getCheckoutDocs()).toHaveLength(0)

  await button(page, "Besuch starten").click()
  await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
  expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
})

test("'Zu meinem Besuch' leads to the check-in, where nothing counts down", async ({
  page,
}) => {
  await tap(page)
  await button(page, "Zu meinem Besuch").click(ARRIVES)
  await expect(page.getByTestId("identity-strip")).toContainText("NFC Tester")
  await expect(greetingWall(page, "idle")).toBeAttached()

  await page.waitForTimeout(9_500)
  expect(await getCheckoutDocs()).toHaveLength(0)
  await page.getByTestId("checkin-start-visit").click()
  await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
  expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
})

test.describe("a badge's first tap", () => {
  test.beforeEach(() => resetBadge(NFC_TAG_UID, { firstTap: true }))

  test("explains, starts nothing by itself, and can just be tried", async ({
    page,
  }) => {
    await tap(page)
    await expect(button(page, "Besuch jetzt starten")).toBeVisible(ARRIVES)
    await page.waitForTimeout(9_500)
    expect(await getCheckoutDocs()).toHaveLength(0)

    await button(page, "Nur ausprobiert").click()
    await expect(page.getByText("es wurde nichts gestartet")).toBeVisible(ARRIVES)
    await expect(startScreen(page)).toBeVisible()
    await expect(page).not.toHaveURL(/tried=/)
    expect(await resets(page)).toBe("1")
    expect(await getCheckoutDocs()).toHaveLength(0)
  })

  test("'Besuch jetzt starten' starts the visit", async ({ page }) => {
    await tap(page)
    await button(page, "Besuch jetzt starten").click(ARRIVES)
    await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
  })
})

test.describe("a second badge", () => {
  test("during the countdown: the first visit starts, the wall stays", async ({
    page,
  }) => {
    await tap(page)
    await expect(greetingWall(page)).toContainText("NFC", ARRIVES)
    const { picc2, cmac2 } = taps()
    await fakeNfcTap(page, picc2, cmac2)

    await expect(greetingWall(page)).toContainText("Zweit", ARRIVES)
    await expect(greetingWall(page)).toContainText("Besuch von NFC gestartet.")
    await expect(page.getByRole("alertdialog")).toHaveCount(0)
    await expect(page).not.toHaveURL(/started=|wall=/)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(1)

    // And the second person's countdown is their own.
    await expect(page.getByText("Besuch von Zweit gestartet.")).toBeVisible(STARTED)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
    expect(await openVisits(NFC_USER_ID_2)).toHaveLength(1)
  })

  test("once it is stopped: asks first", async ({ page }) => {
    await tap(page)
    await expect(greetingWall(page)).toBeVisible(ARRIVES)
    await page.keyboard.press("Shift")
    const { picc2, cmac2 } = taps()
    await fakeNfcTap(page, picc2, cmac2)

    const dialog = page.getByRole("alertdialog")
    await expect(dialog).toContainText("NFC", ARRIVES)
    await dialog.getByRole("button", { name: "Abbrechen" }).click()
    await expect(greetingWall(page)).toContainText("NFC")

    await fakeNfcTap(page, picc2, cmac2)
    await dialog.getByRole("button", { name: "Benutzer wechseln" }).click(ARRIVES)
    await expect(greetingWall(page)).toContainText("Zweit", ARRIVES)
    expect(await getCheckoutDocs()).toHaveLength(0)
  })

  test("of nobody: offered for sale, the countdown stops", async ({ page }) => {
    await tap(page)
    await expect(greetingWall(page)).toBeVisible(ARRIVES)
    const { piccUnassigned, cmacUnassigned } = taps()
    await fakeNfcTap(page, piccUnassigned, cmacUnassigned)
    await expect(page.getByRole("alertdialog")).toBeVisible(ARRIVES)
    await page.waitForTimeout(9_500)
    expect(await getCheckoutDocs()).toHaveLength(0)
  })
})

test("an unknown badge on the start screen: no wall, the field comes back", async ({
  page,
}) => {
  const { piccUnassigned, cmacUnassigned } = taps()
  await page.goto("/checkin?kiosk")
  await expect(page.getByTestId("nfc-affordance")).toBeVisible()
  await fakeNfcTap(page, piccUnassigned, cmacUnassigned)
  await expect(page.getByTestId("badge-signin-first-dialog")).toBeVisible(ARRIVES)
  await expect(greetingWall(page, "idle")).toBeAttached()
  await expect(page.getByTestId("nfc-affordance")).toHaveAttribute(
    "data-mode",
    "hero",
  )
})

test("an incomplete profile is asked for first and lands on the check-in", async ({
  page,
}) => {
  const userRef = getAdminFirestore().doc(`users/${NFC_USER_ID}`)
  const { termsAcceptedAt } = (await userRef.get()).data()!
  await userRef.update({ termsAcceptedAt: null })
  try {
    await tap(page)
    await expect(page.getByRole("dialog")).toBeVisible(ARRIVES)
    await expect(greetingWall(page, "idle")).toBeAttached()
    await page.waitForTimeout(9_500)
    expect(await getCheckoutDocs()).toHaveLength(0)
  } finally {
    await userRef.update({ termsAcceptedAt })
  }
})

test("a start the server refuses leaves the greeting, without its countdown", async ({
  page,
}) => {
  // A countdown run out, a refusal, and a whole start after it.
  test.slow()
  await setCheckoutCreates(false)
  try {
    await tap(page)
    await expect(greetingWall(page)).toBeVisible(ARRIVES)
    await expect(page.locator("[data-sonner-toast]")).toBeVisible(STARTED)
    await expect(button(page, "Besuch starten")).toBeEnabled()
    await expect(button(page, "Besuch starten")).not.toHaveAttribute(
      "data-countdown",
      "running",
    )
    expect(await resets(page)).toBeNull()
  } finally {
    await setCheckoutCreates(true)
  }
  await button(page, "Besuch starten").click()
  await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
  expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
})

/** Has the emulator refuse every client's new checkout, or the real rules. */
async function setCheckoutCreates(allowed: boolean) {
  const rules = readFileSync(
    path.resolve(__dirname, "../../../../firestore/firestore.rules"),
    "utf-8",
  )
  const start = "allow create: if request.resource.data.status == 'open'"
  expect(rules).toContain(start)
  const res = await fetch(
    `http://127.0.0.1:${E2E_PORTS.firestore}/emulator/v1/projects/oww-maco:securityRules`,
    {
      method: "PUT",
      body: JSON.stringify({
        rules: {
          files: [
            {
              name: "firestore.rules",
              content: allowed
                ? rules
                : rules.replace(start, "allow create: if false && true"),
            },
          ],
        },
      }),
    },
  )
  expect(res.ok).toBe(true)
}

test.describe("screenshots", () => {
  // Drawn still, so that a picture of it is always the same.
  const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240">
    <rect x="60" y="50" width="200" height="140" fill="#8ab5b0"/>
    <circle cx="160" cy="120" r="50" fill="#d9a441"/></svg>`

  /** Swaps parts of the greeting the server answers. */
  async function withGreeting(page: Page, over: Partial<KioskGreeting>) {
    await page.route("**/authCall", async (route) => {
      const response = await route.fetch()
      const json = await response.json().catch(() => null)
      if (json?.result?.greeting) Object.assign(json.result.greeting, over)
      await route.fulfill({ response, json })
    })
  }

  /** The countdown is held still and must not be run to its end, as
   * Playwright does with animations; so wait for the others instead. */
  async function shoot(page: Page, name: string) {
    await expect(greetingWall(page)).toBeVisible(ARRIVES)
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.fonts.ready)
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document
              .getAnimations()
              .filter(
                (a) =>
                  a.playState === "running" &&
                  // Hidden spinners, and the badge field below the wall.
                  a.effect?.getComputedTiming().endTime !== Infinity,
              ).length,
        ),
      )
      .toBe(0)
    await expect(page).toHaveScreenshot(name, { animations: "allow" })
  }

  test.beforeEach(({ page }) => installFakeKioskBridge(page, { freezeAutoStart: true }))

  test("a newcomer's greeting", async ({ page }) => {
    await withGreeting(page, { illustrationSvg: PICTURE })
    await tap(page)
    await shoot(page, "greeting-standard.png")
  })

  test("with pennants, for a regular", async ({ page }) => {
    await withGreeting(page, {
      layout: "wimpel",
      illustrationSvg: PICTURE,
      howto: null,
      countdownSeconds: 5,
    })
    await tap(page)
    await shoot(page, "greeting-wimpel.png")
  })

  test("a badge's first tap", async ({ page }) => {
    await resetBadge(NFC_TAG_UID, { firstTap: true })
    await withGreeting(page, { illustrationSvg: PICTURE })
    await tap(page)
    await shoot(page, "greeting-first-badge.png")
  })
})
