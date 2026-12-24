// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { initializeApp, getApps } from "firebase-admin/app"
import { getAuth, type Auth } from "firebase-admin/auth"
import { getFirestore, type Firestore } from "firebase-admin/firestore"
import type { Page } from "@playwright/test"

export const PROJECT_ID = "oww-maco"

// Set by scripts/port-block.ts; the defaults are those of firebase.e2e.json.
export const E2E_PORTS = {
  auth: Number(process.env.EMULATOR_AUTH_PORT ?? 9199),
  firestore: Number(process.env.EMULATOR_FIRESTORE_PORT ?? 8180),
  hosting: Number(process.env.EMULATOR_HOSTING_PORT ?? 5150),
}

/** The app and the MCP server, as the functions emulator names it in links. */
export const APP_ORIGIN = `http://localhost:${E2E_PORTS.hosting}`

function ensureApp() {
  process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${E2E_PORTS.firestore}`
  process.env.FIREBASE_AUTH_EMULATOR_HOST = `127.0.0.1:${E2E_PORTS.auth}`
  return getApps()[0] ?? initializeApp({ projectId: PROJECT_ID })
}

export function getAdminFirestore(): Firestore {
  return getFirestore(ensureApp())
}

export function getAdminAuth(): Auth {
  return getAuth(ensureApp())
}

const MCP_COLLECTIONS = [
  "mcpAuthRequests",
  "mcpAuthCodes",
  "mcpGrants",
  "mcpTokens",
  "mcpSessions",
  "mcpQueries",
  "mcpPages",
  "mcpChanges",
]

/** Forgets every connection and everything Claude made. */
export async function clearMcp(): Promise<void> {
  const db = getAdminFirestore()
  const batch = db.batch()
  for (const name of MCP_COLLECTIONS) {
    for (const doc of (await db.collection(name).get()).docs) batch.delete(doc.ref)
  }
  await batch.commit()
}

/** Waits for the function that copies the admin role into the claim. */
export async function waitForAdminClaim(uid: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if ((await getAdminAuth().getUser(uid)).customClaims?.admin === true) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`The admin claim did not reach ${uid}`)
}

/** Presses the button; plays Google's window, for which the emulator stands in. */
export async function chooseGoogleAccount(page: Page, button: string, email: string) {
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    page.getByRole("button", { name: button }).click(),
  ])
  // Its buttons do nothing until a script from another server has loaded.
  await popup.waitForLoadState("load")
  await popup.locator(".js-new-account").click()
  await popup.locator("#email-input").fill(email)
  await popup.locator("#sign-in").click()
}

/** From the sign-in page on to wherever the person was going. */
export async function signInWithGoogle(page: Page, email: string) {
  await page.waitForURL((url) => url.pathname === "/login")
  await chooseGoogleAccount(page, "Mit Google anmelden", email)
}

/** The frame that runs Claude's HTML, inside the one that is ours. */
export function innerFrame(page: Page) {
  return page.frameLocator("main iframe").frameLocator("iframe")
}
