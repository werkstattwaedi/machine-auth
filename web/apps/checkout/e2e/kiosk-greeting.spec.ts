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
import { Timestamp } from "firebase-admin/firestore"
import type { KioskGreeting } from "@oww/shared"
import {
  clearCheckoutsDeep,
  E2E_PORTS,
  expectToastOffFooter,
  fakeNfcTap,
  getAdminFirestore,
  getCheckoutDocs,
  greetingWall,
  installFakeKioskBridge,
  KIOSK_DESKTOP_ONLY,
  openGuestSection,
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

test("a key pressed while the badge is checked: greeted, no countdown", async ({
  page,
}) => {
  const answered = await holdBadgeCheck(page)
  await tap(page)
  await expect(greetingWall(page, "loading")).toBeAttached()
  await page.keyboard.press("Shift")
  answered()
  await expect(greetingWall(page)).toBeVisible(ARRIVES)
  await expect(button(page, "Besuch starten")).not.toHaveAttribute(
    "data-countdown",
    "running",
  )
  await page.waitForTimeout(9_500)
  expect(await getCheckoutDocs()).toHaveLength(0)
})

test("the same badge read again: the countdown just goes on", async ({ page }) => {
  await tap(page)
  await expect(greetingWall(page)).toBeVisible(ARRIVES)
  const { picc, cmac } = taps()
  await fakeNfcTap(page, picc, cmac)
  await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
  await expect(startScreen(page)).toBeVisible()
  await expect(page.getByRole("alertdialog")).toHaveCount(0)
  expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
})

test("a failed check over a live session doesn't greet that person again", async ({
  page,
}) => {
  await tap(page)
  await button(page, "Zu meinem Besuch").click(ARRIVES)
  await expect(greetingWall(page, "idle")).toBeAttached()
  // As the browser's back button would, to an older tap. Its `cmac` also
  // looks like a number, as one in a thousand does.
  await page.evaluate(() =>
    history.pushState(
      null,
      "",
      "/checkin?kiosk&picc=00112233445566778899001122334455&cmac=1234567890123456",
    ),
  )
  await expect(page.getByTestId("identity-strip")).toContainText("NFC Tester")
  await page.waitForTimeout(9_500)
  await expect(greetingWall(page, "idle")).toBeAttached()
  expect(await getCheckoutDocs()).toHaveLength(0)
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

test("'Abbrechen' leaves without a visit, for the next person", async ({ page }) => {
  await tap(page)
  await button(page, "Abbrechen").click(ARRIVES)
  await expect(page.getByText("es wurde nichts gestartet")).toBeVisible(ARRIVES)
  await expect(startScreen(page)).toBeVisible()
  await expect(greetingWall(page, "idle")).toBeAttached()
  await expect(page.locator("#page-still")).toHaveCount(0)
  expect(await resets(page)).toBe("1")
  expect(await getCheckoutDocs()).toHaveLength(0)
})

test("back on the start screen, nobody sees the page being replaced", async ({
  page,
}) => {
  await page.goto("/checkin?kiosk")
  await expect(page.getByTestId("nfc-affordance")).toBeVisible()
  const look = () => page.screenshot({ animations: "disabled" })
  const { picc, cmac } = taps()
  await fakeNfcTap(page, picc, cmac)
  await button(page, "Abbrechen").waitFor(ARRIVES)

  // The old page, still being wiped.
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>
    w.__fakeWipe = new Promise((wiped) => (w.wiped = wiped))
  })
  await button(page, "Abbrechen").click()
  // The wall is back and gone; the page stays as it is until the wipe is done.
  await expect(page.locator(".gst-overlay .gst-wall")).toHaveCSS("opacity", "0")
  await expect(startScreen(page)).toBeVisible()
  await expect(page.locator(".gst-header")).toHaveCSS("clip-path", /^inset\([1-9]/)
  const oldPage = await look()

  // The new one, before its code is there.
  let load = () => {}
  const loads = new Promise<void>((resolve) => (load = resolve))
  await page.route("**/src/main.tsx*", async (route) => {
    await loads
    await route.continue()
  })
  await page.evaluate(() => (window as unknown as { wiped: () => void }).wiped())
  const still = page.locator("#page-still")
  await expect(still).toBeVisible(ARRIVES)
  await expect(page.locator("#root")).toBeEmpty()
  expect((await look()).equals(oldPage)).toBe(true)

  load()
  await expect(still).toHaveCount(0, ARRIVES)
  await expect(page.getByText("es wurde nichts gestartet")).toBeVisible(ARRIVES)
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
    await expectToastOffFooter(page)

    // The next person isn't bid farewell: long before the toast's time is up.
    const { picc2, cmac2 } = taps()
    await fakeNfcTap(page, picc2, cmac2)
    await expect(greetingWall(page)).toContainText("Zweit", { timeout: 3_500 })
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, {
      timeout: 500,
    })
  })

  test("'Besuch jetzt starten' starts the visit", async ({ page }) => {
    await tap(page)
    await button(page, "Besuch jetzt starten").click(ARRIVES)
    await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
  })
})

test.describe("a second badge", () => {
  test("on a first badge's screen: asks first; that badge itself doesn't", async ({
    page,
  }) => {
    await resetBadge(NFC_TAG_UID, { firstTap: true })
    await tap(page)
    await expect(button(page, "Nur ausprobiert")).toBeVisible(ARRIVES)
    const { picc, cmac, picc2, cmac2 } = taps()
    const looked = page.waitForResponse("**/authCall")
    await fakeNfcTap(page, picc, cmac)
    await looked
    await page.waitForTimeout(500)
    await expect(page.getByRole("alertdialog")).toHaveCount(0)
    await expect(button(page, "Nur ausprobiert")).toBeVisible()

    await fakeNfcTap(page, picc2, cmac2)
    const dialog = page.getByRole("alertdialog")
    await dialog.getByRole("button", { name: "Benutzer wechseln" }).click(ARRIVES)
    await expect(greetingWall(page)).toContainText("Zweit", ARRIVES)
    expect(await getCheckoutDocs()).toHaveLength(0)
  })

  // Before the page is gone; one tapped while the next loads can't be read.
  for (const delay of [0, 100]) {
    test(`${delay} ms after 'Nur ausprobiert': is greeted, not lost`, async ({
      page,
    }) => {
      await resetBadge(NFC_TAG_UID, { firstTap: true })
      await tap(page)
      await button(page, "Nur ausprobiert").click(ARRIVES)
      await page.waitForTimeout(delay)
      const { picc2, cmac2 } = taps()
      await fakeNfcTap(page, picc2, cmac2)
      await expect(greetingWall(page)).toContainText("Zweit", ARRIVES)
      await expect(page.getByRole("alertdialog")).toHaveCount(0)
    })
  }

  test("whose owner has a visit open: lands on it, the first visit is told", async ({
    page,
  }) => {
    const db = getAdminFirestore()
    const userRef = db.doc(`users/${NFC_USER_ID_2}`)
    await db.collection("checkouts").add({
      userId: userRef,
      firebaseUid: null,
      status: "open",
      usageType: "regular",
      created: Timestamp.now(),
      workshopsVisited: [],
      persons: [
        {
          name: "Zweit Badge",
          email: "",
          userType: "erwachsen",
          usageType: "regular",
          userRef,
        },
      ],
      modifiedBy: null,
      modifiedAt: Timestamp.now(),
    })
    await tap(page)
    await expect(greetingWall(page)).toBeVisible(ARRIVES)
    const { picc2, cmac2 } = taps()
    await fakeNfcTap(page, picc2, cmac2)
    await expect(page.getByTestId("identity-strip")).toContainText("Zweit", ARRIVES)
    await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible()
    await expect(greetingWall(page, "idle")).toBeAttached()
    await expectToastOffFooter(page)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
    expect(await openVisits(NFC_USER_ID_2)).toHaveLength(1)
  })

  test("during the countdown: the first visit starts, the badge field reads the next", async ({
    page,
  }) => {
    await tap(page)
    await expect(greetingWall(page)).toContainText("NFC", ARRIVES)
    const { picc2, cmac2 } = taps()
    await fakeNfcTap(page, picc2, cmac2)
    await expect(greetingWall(page, "switching")).toBeAttached(ARRIVES)
    // The next page gets no answer yet, to look at what it shows meanwhile.
    const answered = await holdBadgeCheck(page)
    const reading = greetingWall(page, "loading")
    await expect(reading).toContainText("Besuch von NFC gestartet", ARRIVES)
    await expect(page.locator("#page-still")).toHaveCount(0, ARRIVES)
    await expect(startScreen(page)).toBeVisible()
    answered()

    await expect(greetingWall(page)).toContainText("Zweit", ARRIVES)
    await expect(page.getByRole("alertdialog")).toHaveCount(0)
    await expect(page).not.toHaveURL(/started=/)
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

test.describe("whatever happens, the page gets free for the next person", () => {
  test("a badge of nobody while the visit is started for a second one", async ({
    page,
  }) => {
    await tap(page)
    await expect(greetingWall(page)).toBeVisible(ARRIVES)
    await page.route("**/Write/channel**", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      await route.continue().catch(() => {})
    })
    const { picc2, cmac2, piccUnassigned, cmacUnassigned } = taps()
    await fakeNfcTap(page, picc2, cmac2)
    await expect(greetingWall(page, "switching")).toBeAttached(ARRIVES)
    await fakeNfcTap(page, piccUnassigned, cmacUnassigned)
    await expect.poll(() => resets(page), { timeout: 25_000 }).not.toBeNull()
    await expect(startScreen(page)).toBeVisible(ARRIVES)
    await expect(greetingWall(page, "idle")).toBeAttached(ARRIVES)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
  })

  test("without a network: covered, and back with it", async ({ page, context }) => {
    test.slow()
    await resetBadge(NFC_TAG_UID, { firstTap: true })
    await tap(page)
    await expect(button(page, "Nur ausprobiert")).toBeVisible(ARRIVES)
    await context.setOffline(true)
    await button(page, "Nur ausprobiert").click()
    await expect(page.getByTestId("offline-cover")).toBeVisible(ARRIVES)
    await page.waitForTimeout(4_000)
    await expect(page.getByTestId("offline-cover")).toBeVisible()
    await context.setOffline(false)
    await expect(page.getByTestId("offline-cover")).toHaveCount(0, ARRIVES)
    await expect(startScreen(page)).toBeVisible(ARRIVES)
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
    // The toast leaves the button free to try again with.
    await button(page, "Besuch starten").click({ trial: true, timeout: 1_500 })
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

// Firebase signs in whoever's answer comes last; only the real SDK shows it.
for (const [name, delay] of [
  ["slow", 1_500],
  ["hung", 60_000],
] as const) {
  test(`a badge tapped during a ${name} sign-in is the one signed in`, async ({
    page,
  }) => {
    test.slow()
    let signIns = 0
    await page.route("**/accounts:signInWithCustomToken**", async (route) => {
      if (++signIns === 1) await new Promise((r) => setTimeout(r, delay))
      // The hung one's page is gone by then.
      await route.continue().catch(() => {})
    })
    const firstSignIn = page.waitForRequest("**/accounts:signInWithCustomToken**")
    await tap(page)
    await firstSignIn
    const { picc2, cmac2 } = taps()
    await fakeNfcTap(page, picc2, cmac2)
    await expect(greetingWall(page)).toContainText("Zweit", ARRIVES)
    await page.waitForTimeout(1_500)
    // The rules let only the signed-in person start their visit.
    await button(page, "Besuch starten").click()
    await expect(page.getByText("Besuch von Zweit gestartet.")).toBeVisible(STARTED)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(0)
    expect(await openVisits(NFC_USER_ID_2)).toHaveLength(1)
  })
}

for (const emptied of [false, true]) {
  test(`a badge tapped during a guest's slow sign-in is the one signed in${
    emptied ? ", also over the emptied form" : ""
  }`, async ({ page }) => {
    test.slow()
    await page.route("**/accounts:signUp**", async (route) => {
      await new Promise((r) => setTimeout(r, 3_000))
      await route.continue().catch(() => {})
    })
    await page.goto("/checkin?kiosk")
    await openGuestSection(page)
    const typed = {
      Vorname: "Gast",
      Nachname: "Muster",
      "E-Mail": "gast@example.com",
    }
    const field = (label: string) =>
      page.locator(`label:has-text("${label}")`).locator("..").locator("input")
    for (const [label, text] of Object.entries(typed)) {
      await field(label).fill(text)
    }
    await page.locator("#terms-accept").click()
    const guestSignIn = page.waitForRequest("**/accounts:signUp**")
    await page.getByRole("button", { name: "Weiter" }).click()
    await guestSignIn
    if (emptied) {
      for (const label of Object.keys(typed)) await field(label).fill("")
      await page.locator("#terms-accept").click()
    }
    const { picc, cmac } = taps()
    await fakeNfcTap(page, picc, cmac)
    if (!emptied) {
      await page
        .getByRole("alertdialog")
        .getByRole("button")
        .last()
        .click(ARRIVES)
    }
    await expect(greetingWall(page)).toContainText("NFC", ARRIVES)
    await page.waitForTimeout(3_000)
    // The rules let only the signed-in person start their visit.
    await button(page, "Besuch starten").click()
    await expect(page.getByText("Besuch von NFC gestartet.")).toBeVisible(STARTED)
    expect(await getCheckoutDocs()).toHaveLength(1)
    expect(await openVisits(NFC_USER_ID)).toHaveLength(1)
  })
}

test("on a running visit, changes count at once, here and from elsewhere", async ({
  page,
}) => {
  const db = getAdminFirestore()
  const userRef = db.doc(`users/${NFC_USER_ID}`)
  const person = {
    name: "NFC Tester",
    email: "",
    userType: "erwachsen",
    usageType: "regular",
    userRef,
  }
  const visit = await db.collection("checkouts").add({
    userId: userRef,
    status: "open",
    usageType: "regular",
    created: Timestamp.now(),
    workshopsVisited: [],
    persons: [person],
    modifiedBy: null,
    modifiedAt: Timestamp.now(),
    firebaseUid: null,
  })
  await tap(page)
  const usage = page.getByTestId("identity-strip").getByRole("combobox")
  await expect(usage).toBeVisible(ARRIVES)
  // Used up: loaded again, the address could only be refused.
  await expect(page).not.toHaveURL(/picc=/)

  await usage.click()
  await page.getByRole("option").nth(1).click()
  const stored = async () => (await visit.get()).data()!.persons[0].usageType
  await expect.poll(stored).not.toBe("regular")

  const chosen = await usage.textContent()

  await visit.update({ persons: [person], usageType: "regular" })
  await expect(usage).not.toHaveText(chosen!)
  expect(await stored()).toBe("regular")

  // Somebody else's badge right after a change: stored before the wipe.
  await usage.click()
  await page.getByRole("option").nth(1).click()
  const { picc2, cmac2 } = taps()
  await fakeNfcTap(page, picc2, cmac2)
  const dialog = page.getByRole("alertdialog")
  await expect(dialog).not.toContainText("verloren", ARRIVES)
  await dialog.getByRole("button", { name: "Benutzer wechseln" }).click(ARRIVES)
  await expect(greetingWall(page)).toContainText("Zweit", ARRIVES)
  expect(await stored()).not.toBe("regular")
})

/** Holds back the answer to the next badge check until called. */
async function holdBadgeCheck(page: Page) {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  await page.route("**/authCall", async (route) => {
    if (route.request().postData()?.includes("verifyTagCheckout")) await released
    await route.continue()
  })
  return release
}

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

  for (const layout of ["standard", "wimpel"] as const) {
    test(`the text ends before the picture: ${layout}`, async ({ page }) => {
      await withGreeting(page, {
        layout,
        title: "Guete Morge, Maximilian-Alexander!",
        line: "Hüt isch en guete Tag zum öppis Neus usprobiere, und wenn's nöd klappt, chunsch morn eifach nomal verbi.",
        illustrationSvg: PICTURE,
        howto: null,
      })
      await tap(page)
      await expect(greetingWall(page)).toBeVisible(ARRIVES)
      await expect(greetingWall(page).locator(".gst-art img")).toBeVisible(ARRIVES)
      await page.evaluate(() => document.fonts.ready)
      const gap = await page.evaluate(() => {
        const text = document.createRange()
        text.selectNodeContents(document.querySelector(".gst-text")!)
        const right = Math.max(
          ...[...text.getClientRects()].map((rect) => rect.right),
        )
        const art = document.querySelector(".gst-art")!.getBoundingClientRect()
        // No seeded picture begins further left than this (of its 320 units).
        return art.left + (25 / 320) * art.width - right
      })
      expect(gap).toBeGreaterThan(20)
    })
  }

  test("a badge's first tap", async ({ page }) => {
    await resetBadge(NFC_TAG_UID, { firstTap: true })
    await withGreeting(page, { illustrationSvg: PICTURE })
    await tap(page)
    await shoot(page, "greeting-first-badge.png")
  })
})
