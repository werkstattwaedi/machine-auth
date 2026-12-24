// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What a test needs to walk an online payment (ADR-0056): the method switched
 * on in the page, data to pay for, and Wallee's side of it. The functions
 * emulator keeps each transaction as a doc in `testing_wallee`
 * (functions/src/payments/wallee_fake.ts); setting its state is what the
 * person did on Wallee's page.
 */

import { existsSync, readFileSync } from "fs"
import path from "path"
import { fileURLToPath } from "url"
import { expect, type BrowserContext, type Page } from "@playwright/test"
import { Timestamp } from "firebase-admin/firestore"
import {
  clearCheckoutsDeep,
  clearCollections,
  getAdminFirestore,
  waitForLoginCode,
} from "./helpers"
import { AUTH_USER_EMAIL } from "./global-setup"

const WALLEE_PAGE = "https://wallee.invalid"
const FUNCTIONS_ENV = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../functions/.env.local",
)

/**
 * With the operations repo next to it, the test broker writes the local
 * config instead of the CI fixture, and that one may not offer the method.
 */
export function serverOffersOnlinePayment(): boolean {
  if (!existsSync(FUNCTIONS_ENV)) return false
  const env = readFileSync(FUNCTIONS_ENV, "utf-8")
  return (
    /^PAYMENT_METHODS_WEB=.*\bwallee_web\b/m.test(env) &&
    /^WALLEE_SPACE_ID=.+/m.test(env) &&
    /^WALLEE_REFERENCE_PREFIX=[PS]/m.test(env)
  )
}

/**
 * Switches the method on: its feature flag (ADR-0058), and its entry in the
 * method list, that one in the page only: it is off by default, and the
 * other specs and their screenshots show the default. Also answers for
 * Wallee's payment page, which must never be reached.
 */
export async function enableOnlinePayment(
  context: BrowserContext,
  methods = "rechnung,monthly,wallee_web",
) {
  await getAdminFirestore().doc("config/flags").set({ values: { walleeWeb: true } })
  await context.route(/\/src\/lib\/payment-config\.ts/, async (route) => {
    const response = await route.fetch()
    const source = await response.text()
    const changed = source.replace(
      /("VITE_PAYMENT_METHODS_WEB":\s*)"[^"]*"/,
      `$1"${methods}"`,
    )
    if (changed === source) throw new Error("payment-config.ts: no method list to replace")
    await route.fulfill({ response, body: changed })
  })
  await context.route(`${WALLEE_PAGE}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Wallee</title><h1>Wallee</h1>" }),
  )
}

export async function signIn(page: Page) {
  // Also resets the 60 s rate limit per e-mail.
  await clearCollections("loginCodes")
  await page.goto("/login")
  await page.getByTestId("login-email-input").fill(AUTH_USER_EMAIL)
  await page.getByTestId("login-email-submit").click()
  await expect(page.getByTestId("login-code-stage")).toBeVisible({ timeout: 5000 })
  const entry = await waitForLoginCode(AUTH_USER_EMAIL)
  await page.getByTestId("login-code-input").fill(entry!.code)
  await page.getByTestId("login-code-submit").click()
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 10_000 })
}

/** An open visit of today with CHF 6 of material; its fee is CHF 15. */
export async function seedVisit(): Promise<string> {
  await clearCheckoutsDeep()
  const db = getAdminFirestore()
  const uid = process.env.E2E_AUTH_USER_UID!
  const userRef = db.collection("users").doc(uid)
  const ref = db.collection("checkouts").doc()
  await ref.set({
    userId: userRef,
    status: "open",
    usageType: "regular",
    created: Timestamp.now(),
    workshopsVisited: ["holz"],
    persons: [
      { name: "E2E Testuser", email: AUTH_USER_EMAIL, userType: "erwachsen", userRef },
    ],
    modifiedBy: uid,
    modifiedAt: Timestamp.now(),
    firebaseUid: uid,
  })
  await ref.collection("items").add({
    workshop: "holz",
    description: "Schleifpapier",
    origin: "manual",
    catalogId: null,
    pricingModel: "count",
    created: Timestamp.now(),
    quantity: 3,
    unitPrice: 2,
    totalPrice: 6,
  })
  return ref.id
}

/** An older open bill, and one newer than the last imported statement. */
export async function seedOpenBills(): Promise<{ older: string; newer: string }> {
  await clearCheckoutsDeep()
  await clearCollections("bills")
  const db = getAdminFirestore()
  const uid = process.env.E2E_AUTH_USER_UID!
  const daysAgo = (n: number) => Timestamp.fromMillis(Date.now() - n * 24 * 3600 * 1000)
  await db.doc("config/paymentImport").set({ reconciledUntil: daysAgo(10) })
  const seed = async (id: string, referenceNumber: number, amount: number, age: number) => {
    const visit = db.collection("checkouts").doc(`${id}-visit`)
    await visit.set({
      userId: db.collection("users").doc(uid),
      status: "closed",
      created: daysAgo(age),
      closedAt: daysAgo(age),
      workshopsVisited: ["holz"],
      persons: [],
      usageType: "regular",
    })
    await db.collection("bills").doc(id).set({
      userId: db.collection("users").doc(uid),
      checkouts: [visit],
      referenceNumber,
      amount,
      currency: "CHF",
      paymentMethod: "rechnung",
      document: "rechnung",
      paymentMethodConfirmationTime: daysAgo(age),
      paymentMethodConfirmationSource: "user",
      storagePath: `bills/${id}.pdf`,
      created: daysAgo(age),
      paidAt: null,
      paidVia: null,
    })
    return id
  }
  return {
    older: await seed("e2eOnlineOlder", 2500010, 42.5, 40),
    newer: await seed("e2eOnlineNewer", 2500020, 18, 2),
  }
}

/** Waits until the page left for Wallee; returns the transaction's id. */
export async function arriveAtWallee(page: Page): Promise<string> {
  await page.waitForURL(`${WALLEE_PAGE}/payment/*`, { timeout: 20_000 })
  return new URL(page.url()).pathname.split("/").pop()!
}

function transactionDoc(id: string) {
  return getAdminFirestore().collection("testing_wallee").doc(id)
}

export async function setWalleeState(id: string, state: string) {
  await transactionDoc(id).update({ state })
}

/** The person is done at Wallee: its outcome, then the way back. */
export async function returnFromWallee(page: Page, id: string, state: string) {
  await setWalleeState(id, state)
  await page.goto((await transactionDoc(id).get()).get("returnUrl"))
}

export async function chooseOnline(page: Page) {
  await page.getByTestId("payment-option-wallee_web").click()
}

/** The donation field; on a phone its card starts folded. */
export async function donate(page: Page, amount: string) {
  const field = page.getByRole("textbox", { name: "Trinkgeld/Spende" })
  const folded = page.getByRole("button", { name: /Trinkgeld\/Spende/ })
  await expect(field.or(folded)).toBeVisible({ timeout: 15_000 })
  if (await folded.isVisible()) await folded.click()
  await field.fill(amount)
  await field.blur()
}
