// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Full-Seam Frequent Visual Journey BIL-J5 (Admin Correction & Bank Statement
 * Reconciliation) for the Billing Domain Verification Dossier.
 */

import {
  collectBillDeliverable,
  recordUiStep,
  writeSuiteJourneys,
  type DossierJourneyRecord,
  type DossierUiStep,
} from "../../../../scripts/dossier/billing-dossier-lib"
import { test, expect } from "@playwright/test"
import { Timestamp } from "firebase-admin/firestore"
import { clearCollections, getAdminFirestore, signInWithEmailCode } from "./helpers"
import { ADMIN_EMAIL, SEEDED_DIRECTORY_USERS } from "./global-setup"

const ANNA = SEEDED_DIRECTORY_USERS[0].id
const VISIT_ID = "dossier-admin-visit"
const ORIG_BILL_ID = "dossier-admin-bill-orig"
const ORIG_REF = 4300010 // RE-430001
const WALLEE_VISIT_ID = "dossier-wallee-paid-visit"
const WALLEE_BILL_ID = "dossier-wallee-paid-bill"
const WALLEE_REF = 4300020 // RE-430002

function validScorFor(referenceNumber: number): string {
  const payload = String(referenceNumber).padStart(9, "0")
  const rearranged = payload + "RF00"
  const numeric = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55))
  let mod = 0
  for (const digit of numeric) mod = (mod * 10 + Number(digit)) % 97
  const check = String(98 - mod).padStart(2, "0")
  return `RF${check}${payload}`
}

const journeys: DossierJourneyRecord[] = []

test.describe.serial("Billing Admin Visual Journey (BIL-J5)", () => {
  test.afterAll(() => {
    writeSuiteJourneys("admin", journeys)
  })

  test("BIL-J5: Admin revises an unpaid visit & imports camt.053 bank statement", async ({
    page,
  }) => {
    const db = getAdminFirestore()
    const steps: DossierUiStep[] = []
    const annaRef = db.doc(`users/${ANNA}`)
    const created = Timestamp.fromDate(new Date("2026-11-15T10:00:00Z"))

    await db.doc("config/pricing").set(
      {
        entryFees: {
          erwachsen: { regular: 15 },
          kind: { regular: 7.5 },
          firma: { regular: 30 },
        },
        slaLayerPrice: { none: 0.01, member: 0.008 },
        workshops: {
          holz: { label: "Holz", order: 1 },
          metall: { label: "Metall", order: 2 },
        },
        labels: {
          units: { h: "Std.", m2: "m²", m: "m", stk: "Stk.", kg: "kg", chf: "CHF" },
          discounts: { none: "Normal", member: "Mitglied" },
        },
      },
      { merge: true },
    )
    await db
      .doc("config/billing")
      .set({ nextBillNumber: 430010, referenceNumberFormat: "shifted-v1" }, { merge: true })

    // Seed unpaid visit + Rechnung (CHF 43.00)
    await db.collection("checkouts").doc(VISIT_ID).set({
      userId: annaRef,
      status: "closed",
      usageType: "regular",
      created,
      closedAt: created,
      workshopsVisited: ["holz"],
      persons: [
        {
          name: "Anna Architektin",
          email: "anna@werkstattwaedi.ch",
          userType: "erwachsen",
          userRef: annaRef,
        },
      ],
      billRef: db.doc(`bills/${ORIG_BILL_ID}`),
      paymentMethod: "rechnung",
      summary: {
        totalPrice: 43,
        entryFees: 15,
        machineCost: 0,
        materialCost: 28,
        tip: 0,
        discountAmount: 0,
      },
      modifiedBy: null,
      modifiedAt: created,
    })
    await db.collection("checkouts").doc(VISIT_ID).collection("items").doc("item-1").set({
      workshop: "holz",
      description: "Ahorn Massivholz 30 mm",
      type: "material",
      origin: "manual",
      catalogId: null,
      created,
      quantity: 0.5,
      unitPrice: 56,
      totalPrice: 28,
    })
    await db.collection("bills").doc(ORIG_BILL_ID).set({
      userId: annaRef,
      checkouts: [db.doc(`checkouts/${VISIT_ID}`)],
      referenceNumber: ORIG_REF,
      amount: 43,
      currency: "CHF",
      paymentMethod: "rechnung",
      document: "rechnung",
      kind: "invoice",
      storagePath: null,
      created,
      paidAt: null,
      paidVia: null,
      pdfGeneratedAt: created,
      emailSentAt: created,
      paymentMethodConfirmationTime: created,
      paymentMethodConfirmationSource: "user",
      aggregatedIntoBillRef: null,
      source: "checkout",
    })

    // Also seed an already Wallee-paid Quittung (RE-430002) to demonstrate `paidTwice` flagging!
    await db.collection("checkouts").doc(WALLEE_VISIT_ID).set({
      userId: annaRef,
      status: "closed",
      usageType: "regular",
      created,
      closedAt: created,
      workshopsVisited: ["holz"],
      persons: [{ name: "Anna Architektin", email: "anna@werkstattwaedi.ch", userType: "erwachsen", userRef: annaRef }],
      billRef: db.doc(`bills/${WALLEE_BILL_ID}`),
      paymentMethod: "wallee_web",
      summary: { totalPrice: 21, entryFees: 15, machineCost: 0, materialCost: 6, tip: 0, discountAmount: 0 },
      modifiedBy: null,
      modifiedAt: created,
    })
    await db.collection("bills").doc(WALLEE_BILL_ID).set({
      userId: annaRef,
      checkouts: [db.doc(`checkouts/${WALLEE_VISIT_ID}`)],
      referenceNumber: WALLEE_REF,
      amount: 21,
      currency: "CHF",
      paymentMethod: "wallee_web",
      document: "quittung",
      kind: "invoice",
      storagePath: null,
      created,
      paidAt: created,
      paidVia: "wallee_web",
      walleeTransactionId: 99123,
      walleePaymentBrand: "TWINT",
      pdfGeneratedAt: created,
      emailSentAt: created,
      paymentMethodConfirmationTime: created,
      paymentMethodConfirmationSource: "online",
      aggregatedIntoBillRef: null,
      source: "checkout",
    })

    await clearCollections("loginCodes")
    await signInWithEmailCode(page, ADMIN_EMAIL)

    let revBillId = ""
    await test.step("Admin edits unpaid visit and issues -1 revision", async () => {
      await page.goto(`/visits/${VISIT_ID}/correct`)
      await page.getByLabel("Menge Position 1").fill("1")
      await expect(page.getByText("CHF 71.00")).toBeVisible()
      await page.getByLabel("Grund der Korrektur").fill("Mengenkorrektur nach Rückfrage")
      await recordUiStep(
        page,
        "BIL-J5",
        steps,
        "Admin Correction Editor",
        "Admin updates Ahorn 30 mm quantity (0.5 -> 1.0, CHF 71.00) with mandatory audit reason.",
      )

      await page.getByRole("button", { name: "Stornieren und neu ausstellen" }).click()
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Stornieren und neu ausstellen" })
        .click()

      await page.waitForURL(
        (url) => /^\/visits\/[^/]+$/.test(url.pathname) && !url.pathname.includes(VISIT_ID),
      )
      await expect(page.getByTestId("visit-replacement-banner")).toContainText(
        "Korrektur des Besuchs",
      )
      await expect(page.getByText("RE-430001-1", { exact: true })).toBeVisible()
      await recordUiStep(
        page,
        "BIL-J5",
        steps,
        "Replacement Visit & Revision RE-430001-1",
        "Original RE-430001 is marked cancelled; linked revision RE-430001-1 is issued atomically.",
      )

      const origSnap = await db.collection("bills").doc(ORIG_BILL_ID).get()
      revBillId = origSnap.data()!.supersededByBillRef.id
    })

    const revArtifact = await collectBillDeliverable(
      revBillId,
      "Revised Rechnung RE-430001-1 (Supersedes RE-430001)",
    )

    await test.step("Admin imports camt.053 bank statement & spots duplicate payment", async () => {
      await page.goto("/invoices/import")
      const revScor = validScorFor(ORIG_REF + 1) // 4300011 -> RE-430001-1
      const dupWalleeScor = validScorFor(WALLEE_REF) // 4300020 -> already paid via Wallee!
      const camt = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt><Stmt>
    <CreDtTm>2026-11-25T23:59:59Z</CreDtTm>
    <FrToDt><FrDtTm>2026-11-01T00:00:00Z</FrDtTm><ToDtTm>2026-11-25T23:59:59Z</ToDtTm></FrToDt>
    <Acct><Id><IBAN>CH9300762011623852957</IBAN></Id></Acct>
    <Ntry>
      <Amt Ccy="CHF">71.00</Amt>
      <CdtDbtInd>CRDT</CdtDbtInd>
      <BookgDt><Dt>2026-11-20</Dt></BookgDt>
      <NtryDtls><TxDtls>
        <RltdPties><Dbtr><Nm>Anna Architektin</Nm></Dbtr></RltdPties>
        <RmtInf><Strd><CdtrRefInf><Ref>${revScor}</Ref></CdtrRefInf></Strd></RmtInf>
      </TxDtls></NtryDtls>
    </Ntry>
    <Ntry>
      <Amt Ccy="CHF">21.00</Amt>
      <CdtDbtInd>CRDT</CdtDbtInd>
      <BookgDt><Dt>2026-11-21</Dt></BookgDt>
      <NtryDtls><TxDtls>
        <RltdPties><Dbtr><Nm>Anna Architektin</Nm></Dbtr></RltdPties>
        <RmtInf><Strd><CdtrRefInf><Ref>${dupWalleeScor}</Ref></CdtrRefInf></Strd></RmtInf>
      </TxDtls></NtryDtls>
    </Ntry>
  </Stmt></BkToCstmrStmt>
</Document>`

      await page.locator('input[type="file"]').setInputFiles({
        name: "camt053-november.xml",
        mimeType: "application/xml",
        buffer: Buffer.from(camt),
      })

      await expect(page.getByText(/Bank \(camt\.053\) · 2 Zahlungen erkannt/)).toBeVisible()
      await expect(
        page.getByText("Doppelt bezahlt — prüfen und rückerstatten"),
      ).toBeVisible()
      await recordUiStep(
        page,
        "BIL-J5",
        steps,
        "camt.053 Statement Preview & Double-Pay Alert",
        "Matches RE-430001-1 (CHF 71.00) and flags duplicate bank payment on Wallee-settled RE-430002 ('Doppelt bezahlt').",
      )

      await page.getByRole("button", { name: "Zahlungen buchen" }).click()
      await expect(page.getByText("1 Zahlungen gebucht.")).toBeVisible()
      await recordUiStep(
        page,
        "BIL-J5",
        steps,
        "Reconciliation Booked",
        "RE-430001-1 marked paid via ebanking and bank-reconciled coverage date updated.",
      )
    })

    journeys.push({
      id: "BIL-J5",
      title: "Admin · Correction & Bank Import",
      actorAndChannel: "Treasurer / Admin · Admin App",
      invariantsCovered: ["BIL-INV-5", "BIL-INV-6"],
      summary:
        "Revises an unpaid visit into RE-430001-1 and reconciles a camt.053 bank statement while flagging a duplicate transfer on a Wallee-settled bill.",
      steps,
      deliverables: [revArtifact],
    })
  })
})
