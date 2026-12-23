// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Seeds the emulators with an admin, a member, two people Claude may be asked
 * about, and what its tools find. Runs once, before any spec.
 */

import { Timestamp } from "firebase-admin/firestore"
import {
  E2E_PORTS,
  getAdminAuth,
  getAdminFirestore,
  PROJECT_ID,
  waitForAdminClaim,
} from "./helpers"

export const ADMIN_EMAIL = "admin-e2e@werkstattwaedi.ch"
export const ADMIN_UID = "e2e-admin-user-001"
export const NON_ADMIN_EMAIL = "member-e2e@werkstattwaedi.ch"

/** Anna's; shown as RE-002036 (stored numbers are base × 10 + revision). */
export const BILL_OVERDUE_ID = "e2e-bill-overdue"

const PEOPLE = [
  { id: ADMIN_UID, firstName: "Admin", lastName: "Tester", email: ADMIN_EMAIL, admin: true },
  { id: "e2e-member-user-001", firstName: "Member", lastName: "Tester", email: NON_ADMIN_EMAIL },
  { id: "e2e-dir-anna", firstName: "Anna", lastName: "Architektin", email: "anna@example.ch" },
  { id: "e2e-dir-bruno", firstName: "Bruno", lastName: "Bastler", email: "bruno@example.ch" },
]

export default async function globalSetup() {
  for (const url of [
    `http://127.0.0.1:${E2E_PORTS.firestore}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    `http://127.0.0.1:${E2E_PORTS.auth}/emulator/v1/projects/${PROJECT_ID}/accounts`,
  ]) {
    await fetch(url, { method: "DELETE" })
  }

  const db = getAdminFirestore()
  // Fixed dates keep the screenshots the same.
  const at = (iso: string) => Timestamp.fromDate(new Date(iso))

  for (const { id, admin, ...person } of PEOPLE) {
    if (id === ADMIN_UID || person.email === NON_ADMIN_EMAIL) {
      await getAdminAuth().createUser({ uid: id, email: person.email, emailVerified: true })
    }
    await db.doc(`users/${id}`).set({
      ...person,
      roles: admin ? ["admin"] : ["vereinsmitglied"],
      permissions: {},
      userType: "erwachsen",
      termsAcceptedAt: at("2026-01-01T10:00:00Z"),
      created: at("2026-01-01T10:00:00Z"),
    })
  }

  const BILLS = [
    { id: BILL_OVERDUE_ID, user: "e2e-dir-anna", number: 20360, amount: 40, day: "2026-01-15" },
    { id: "e2e-bill-overdue-2", user: "e2e-dir-bruno", number: 20370, amount: 210, day: "2026-03-02" },
    { id: "e2e-bill-overdue-3", user: "e2e-dir-bruno", number: 20380, amount: 12.5, day: "2026-06-20" },
  ]
  for (const { id, user, number, amount, day } of BILLS) {
    await db.doc(`bills/${id}`).set({
      userId: db.doc(`users/${user}`),
      checkouts: [],
      referenceNumber: number,
      amount,
      currency: "CHF",
      created: at(`${day}T10:00:00Z`),
      paidAt: null,
      paidVia: null,
      paymentMethod: "rechnung",
      document: "rechnung",
      storagePath: null,
      // Otherwise the trigger makes the PDF and sends the mail.
      pdfGeneratedAt: at(`${day}T10:05:00Z`),
      emailSentAt: at(`${day}T10:05:00Z`),
    })
  }

  await db.doc("catalog/e2e-cat-ahorn").set({
    code: "3001",
    name: "Ahorn 30 mm",
    labelName: "Ahorn",
    labelMass: "30 mm",
    workshops: ["holz"],
    category: ["Holz"],
    active: true,
    userCanAdd: true,
    variants: [{ id: "default", pricingModel: "area", unitPrice: { default: 72 } }],
    modifiedAt: at("2026-05-01T10:00:00Z"),
  })

  await waitForAdminClaim(ADMIN_UID)
}
