// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Full-Seam Frequent Visual Journeys BIL-J1..J4 for the Billing Domain
 * Verification Dossier (`docs/domains/billing.md`).
 *
 * Drives the real `@oww/checkout` UI against `firestore.rules`, the Functions
 * emulator (`onBillCreate` triggers), and the Storage emulator (real rendered
 * Swiss QR-Bill / Beleg / Sammelrechnung / Quittung PDFs).
 */

import {
  collectBillDeliverable,
  recordUiStep,
  writeSuiteJourneys,
  type DossierJourneyRecord,
  type DossierUiStep,
} from "../../../../scripts/dossier/billing-dossier-lib"
import { test, expect } from "@playwright/test"
import { FieldValue, Timestamp } from "firebase-admin/firestore"
import {
  clearCheckoutsDeep,
  clearCollections,
  getAdminFirestore,
  openGuestSection,
} from "./helpers"
import {
  arriveAtWallee,
  chooseOnline,
  returnFromWallee,
  seedOpenBills,
  seedVisit,
  signIn,
} from "./online-payment"

const journeys: DossierJourneyRecord[] = []

test.describe.serial("Billing Frequent Visual Journeys (BIL-J1..J4)", () => {
  test.afterAll(() => {
    writeSuiteJourneys("checkout", journeys)
  })

  test("BIL-J1: Visitor checks out with QR-Rechnung", async ({ page }) => {
    await clearCheckoutsDeep()
    await clearCollections("bills", "testing_wallee")
    const steps: DossierUiStep[] = []

    await test.step("Guest checks in on own device", async () => {
      await page.goto("/")
      await openGuestSection(page)
      const field = (label: string) =>
        page.locator(`label:has-text("${label}")`).first().locator("..").locator("input")
      await field("Vorname").fill("Max")
      await field("Nachname").fill("Muster")
      await field("E-Mail").fill("max.muster@example.ch")
      await page.locator("#terms-accept").click()
      await recordUiStep(
        page,
        "BIL-J1",
        steps,
        "Guest Check-In",
        "Visitor enters contact details and accepts workshop terms on own device.",
      )
      await page.getByRole("button", { name: "Weiter" }).click()
    })

    await test.step("Select workshop and proceed to Check Out", async () => {
      await expect(page.getByText("Werkstätten wählen")).toBeVisible()
      await page.getByRole("button", { name: "Holz", exact: true }).click()
      await expect(page.getByRole("button", { name: "Material hinzufügen" })).toBeVisible()
      await recordUiStep(
        page,
        "BIL-J1",
        steps,
        "Workshop Activity",
        "Visitor logs workshop presence in Holzwerkstatt.",
      )
      await page.getByRole("button", { name: "Zum Check Out" }).click()
    })

    await test.step("Choose QR-Rechnung and commit promise to pay", async () => {
      await expect(page.getByText("Dein Besuch")).toBeVisible()
      await page.getByRole("button", { name: /Nutzungsgebühren/ }).click()
      await page.getByTestId("payment-option-rechnung").click()
      await expect(page.getByText("Zu bezahlen")).toBeVisible()
      await recordUiStep(
        page,
        "BIL-J1",
        steps,
        "QR-Rechnung Selection",
        "Summary shows CHF 15.00 entry fee and offers QR-Rechnung confirmation.",
      )
      await page.getByRole("button", { name: "Auf Rechnung bezahlen" }).click()
      await expect(page.getByTestId("payment-confirmation")).toBeVisible({ timeout: 15_000 })
      await recordUiStep(
        page,
        "BIL-J1",
        steps,
        "Invoice Confirmed & PDF Ready",
        "Checkout closes atomically, offering immediate PDF download and email confirmation.",
      )
    })

    const db = getAdminFirestore()
    const [closedVisit] = (await db.collection("checkouts").get()).docs
    const billId = closedVisit.data().billRef.id as string
    const deliverable = await collectBillDeliverable(
      billId,
      "Payable Rechnung (with Swiss QR Slip)",
    )

    journeys.push({
      id: "BIL-J1",
      title: "Visitor · QR-Rechnung",
      actorAndChannel: "Guest / Visitor · Own Device",
      invariantsCovered: ["BIL-INV-2", "BIL-INV-7"],
      summary:
        "Own-device visitor checkout commits a promise to pay and issues a payable Rechnung with Swiss QR payment slip.",
      steps,
      deliverables: [deliverable],
    })
  })

  test("BIL-J2: Member defers visit to Sammelrechnung & monthly aggregation", async ({
    page,
  }) => {
    await clearCheckoutsDeep()
    await clearCollections("bills", "testing_wallee")
    const steps: DossierUiStep[] = []
    const db = getAdminFirestore()
    const uid = process.env.E2E_AUTH_USER_UID!
    const userRef = db.collection("users").doc(uid)
    const memRef = db.collection("memberships").doc("dossier-active-mem")

    await memRef.set({
      owner: userRef,
      members: [userRef],
      type: "single",
      status: "active",
      autoRenew: true,
      startDate: Timestamp.fromMillis(Date.now() - 30 * 86400_000),
      endDate: Timestamp.fromMillis(Date.now() + 335 * 86400_000),
    })
    await userRef.update({ activeMembership: memRef })

    try {
      await signIn(page)
      const visitId = await seedVisit()

      await test.step("Member chooses Sammelrechnung at Check Out", async () => {
        await page.goto("/checkout")
        await expect(page.getByTestId("payment-option-monthly")).toBeVisible({
          timeout: 15_000,
        })
        await page.getByTestId("payment-option-monthly").click()
        await recordUiStep(
          page,
          "BIL-J2",
          steps,
          "Member Sammelrechnung Slot",
          "Active member gets Sammelrechnung in the primary 'pay afterwards' slot.",
        )
        await page.getByRole("button", { name: "Auf Sammelrechnung setzen" }).click()
        await expect(page.getByTestId("payment-confirmation")).toBeVisible({
          timeout: 15_000,
        })
        await recordUiStep(
          page,
          "BIL-J2",
          steps,
          "Visit Queued as Beleg",
          "Confirmation states next monthly Sammelrechnung date and recipient email.",
        )
      })

      const closedVisit = (await db.collection("checkouts").doc(visitId).get()).data()!
      const belegId = closedVisit.billRef.id as string
      const belegArtifact = await collectBillDeliverable(
        belegId,
        "1. Per-Visit Queued Beleg (No QR Slip)",
      )

      // Backdate Beleg into previous month and run the real monthly aggregation engine
      const lastMonth = Timestamp.fromMillis(Date.now() - 36 * 86400_000)
      await db.collection("checkouts").doc(visitId).update({ created: lastMonth })
      await db.collection("bills").doc(belegId).update({ created: lastMonth })

      const { runMonthlyBillRun } = await import(
        "../../../../functions/lib/src/invoice/monthly_bill_run.js"
      )
      const summary = await runMonthlyBillRun(new Date())
      expect(summary.invoiceIds.length).toBe(1)
      const sammelId = summary.invoiceIds[0]

      await page.goto("/account/bills")
      await expect(page.getByTestId("bills")).toBeVisible({ timeout: 15_000 })
      await recordUiStep(
        page,
        "BIL-J2",
        steps,
        "Account Rechnungen (Aggregated View)",
        "Monthly Sammelrechnung appears in /account/bills with its collected Beleg nested underneath.",
      )

      const sammelArtifact = await collectBillDeliverable(
        sammelId,
        "2. Monthly Aggregated Sammelrechnung (with Swiss QR Slip)",
      )

      journeys.push({
        id: "BIL-J2",
        title: "Member · Sammelrechnung",
        actorAndChannel: "Active Member · Own Device + Monthly Run",
        invariantsCovered: ["BIL-INV-2", "BIL-INV-3"],
        summary:
          "Member visit issues a non-payable BL-* Beleg; monthly run folds prior-month Belege into one RE-* Sammelrechnung.",
        steps,
        deliverables: [belegArtifact, sammelArtifact],
      })
    } finally {
      await userRef.update({ activeMembership: FieldValue.delete() })
      await memRef.delete()
    }
  })

  test("BIL-J3: Kiosk user pays at Wallee Terminal", async ({ page }) => {
    await clearCheckoutsDeep()
    await clearCollections("bills", "testing_wallee")
    const steps: DossierUiStep[] = []
    const db = getAdminFirestore()

    // Install Kiosk Electron bridge with LTI payment-terminal support
    await page.addInitScript(() => {
      const w = window as unknown as Record<string, any>
      let resolveTerminal: ((res: any) => void) | null = null
      let pendingResult: any = null
      w.__terminalPayReady = false
      w.__approveTerminalTap = () => {
        if (resolveTerminal) {
          const r = resolveTerminal
          resolveTerminal = null
          r({ outcome: "approved" })
        } else {
          pendingResult = { outcome: "approved" }
        }
      }
      w.bridge = {
        mode: "kiosk",
        features: ["nfc", "payment-terminal"],
        bearer: async () => null,
        resetSession: async () => {},
        getUrl: async () => location.href,
        onUrlChange: () => () => {},
        onNfcTag: () => () => {},
        onTerminalEvent: () => () => {},
        terminalAbort: async () => true,
        terminalPay: () => {
          w.__terminalPayReady = true
          if (pendingResult) {
            const res = pendingResult
            pendingResult = null
            return Promise.resolve(res)
          }
          return new Promise((resolve) => {
            resolveTerminal = resolve
          })
        },
      }
    })

    await signIn(page)
    const visitId = await seedVisit()

    await test.step("Start payment at Kiosk Wallee Terminal", async () => {
      await page.goto("/checkout?kiosk=1")
      await expect(page.getByTestId("payment-option-wallee_terminal")).toBeVisible({
        timeout: 15_000,
      })
      await page.getByTestId("payment-option-wallee_terminal").click()
      await expect(page.getByTestId("terminal-waiting")).toBeVisible({
        timeout: 10_000,
      })
      await page.waitForFunction(() => (window as any).__terminalPayReady === true)
      await recordUiStep(
        page,
        "BIL-J3",
        steps,
        "Terminal Armed & Waiting",
        "prepareTerminalPayment snapshots CHF 21.00 on the open visit; kiosk waits for card/TWINT tap.",
      )
    })

    await test.step("Terminal approves tap (parks as AwaitingPayment) & provider settles", async () => {
      await page.evaluate(() => (window as any).__approveTerminalTap())
      await expect(page.getByTestId("payment-confirmation")).toBeVisible({
        timeout: 15_000,
      })
      await recordUiStep(
        page,
        "BIL-J3",
        steps,
        "Terminal Approved (Awaiting Webhook)",
        "Kiosk displays paid confirmation and parks checkout as awaiting_payment (no bill minted yet).",
      )

      // Confirm BIL-INV-1 & BIL-INV-2: parked as awaiting_payment, still no bill!
      await expect
        .poll(async () => (await db.collection("checkouts").doc(visitId).get()).data()?.status)
        .toBe("awaiting_payment")

      const parked = (await db.collection("checkouts").doc(visitId).get()).data()!
      const attempt = parked.terminalAttempts["1"]

      // Provider confirmation settles the snapshot and attaches Wallee's cardholder slip
      const { setWalleeApiForTest } = await import(
        "../../../../functions/lib/src/payments/wallee.js"
      )
      const { settleTransaction } = await import(
        "../../../../functions/lib/src/invoice/terminal_payment.js"
      )
      const walleeTx = {
        id: 88001,
        state: "AUTHORIZED",
        authorizationAmount: attempt.amount,
        currency: "CHF",
        authorizedOn: new Date(),
        merchantReference: attempt.reference,
        userInterfaceType: "TERMINAL",
        terminalId: 300,
        authorizationEnvironment: "PRODUCTION",
        paymentBrand: "TWINT",
      }
      setWalleeApiForTest({
        getTransaction: async () => walleeTx,
        searchPaidTerminalTransactions: async () => [walleeTx],
        searchPaidWebTransactions: async () => [],
        createWebTransaction: async () => {
          throw new Error("unused")
        },
        getPaymentPageUrl: async () => "",
        getCustomerReceiptText: async () =>
          "*** Kundenbeleg ***\nTerminal: OWW-Kiosk A35\nTWINT Acquirer\nBetrag CHF: 21.00\nAutorisierung: 88001",
        isSignatureValid: async () => true,
        listWebhookListeners: async () => [],
      })
      try {
        const referenceEnv = (attempt.reference as string).startsWith("S-") ? "S" : "P"
        const outcome = await settleTransaction(walleeTx, "webhook", {
          spaceId: 100,
          userId: 200,
          terminalId: 300,
          referenceEnv,
        })
        expect(outcome).toBe("settled")
      } finally {
        setWalleeApiForTest(null)
      }
    })

    const settledVisit = (await db.collection("checkouts").doc(visitId).get()).data()!
    const quittungArtifact = await collectBillDeliverable(
      settledVisit.billRef.id,
      "Terminal Quittung (with Wallee Cardholder Slip Page)",
    )

    journeys.push({
      id: "BIL-J3",
      title: "Kiosk · Terminal Payment",
      actorAndChannel: "Workshop User · Kiosk + Wallee A35 Terminal",
      invariantsCovered: ["BIL-INV-1", "BIL-INV-2", "BIL-INV-4"],
      summary:
        "Terminal LTI approval parks checkout as AwaitingPayment; server-verified Wallee confirmation settles Quittung with cardholder receipt.",
      steps,
      deliverables: [quittungArtifact],
    })
  })

  test("BIL-J4: Own-device user pays visit & open Rechnung online", async ({
    page,
    context,
  }) => {
    await clearCheckoutsDeep()
    await clearCollections("bills", "testing_wallee")
    const steps: DossierUiStep[] = []
    const db = getAdminFirestore()

    // Online payment is behind a feature flag (ADR-0058).
    await getAdminFirestore().doc("config/flags").set({ values: { walleeWeb: true } })
    await context.route("https://wallee.invalid/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<title>Wallee</title><h1>Wallee Payment Page</h1>",
      }),
    )

    await signIn(page)
    const visitId = await seedVisit()

    await test.step("Pay open visit via Wallee Payment Page", async () => {
      await page.goto("/checkout")
      await expect(page.getByTestId("checkout-total")).toContainText("21.00")
      await recordUiStep(
        page,
        "BIL-J4",
        steps,
        "Own-Device Online Payment Option",
        "Step 3 offers 'Online bezahlen' directly alongside QR-Rechnung.",
      )
      await chooseOnline(page)
      const txId = await arriveAtWallee(page)
      await returnFromWallee(page, txId, "FULFILL")
      await expect(page.getByTestId("payment-confirmation")).toBeVisible({
        timeout: 20_000,
      })
      await recordUiStep(
        page,
        "BIL-J4",
        steps,
        "Verified Online Return & Quittung",
        "Server re-reads captured transaction from Wallee, closes visit, and issues Quittung.",
      )
    })

    const closedVisit = (await db.collection("checkouts").doc(visitId).get()).data()!
    const visitQuittung = await collectBillDeliverable(
      closedVisit.billRef.id,
      "1. Visit Online Quittung (Born Paid)",
    )

    // Part 2: Retrospectively pay a bank-reconciled open Rechnung under /account/bills
    const { older } = await seedOpenBills()
    const uid = process.env.E2E_AUTH_USER_UID!
    const olderVisitRef = db.collection("checkouts").doc(`${older}-visit`)
    await olderVisitRef.set(
      {
        persons: [
          {
            name: "E2E Testuser",
            email: "e2e-user@example.com",
            userType: "erwachsen",
            userRef: db.collection("users").doc(uid),
          },
        ],
        summary: {
          totalPrice: 42.5,
          entryFees: 15,
          machineCost: 0,
          materialCost: 27.5,
          tip: 0,
          discountAmount: 0,
        },
      },
      { merge: true },
    )
    await olderVisitRef.collection("items").doc("item-1").set({
      workshop: "holz",
      description: "Multiplex Birke 18 mm",
      origin: "manual",
      catalogId: null,
      pricingModel: "area",
      created: Timestamp.now(),
      quantity: 0.5,
      unitPrice: 55,
      totalPrice: 27.5,
    })
    const { tryGeneratePdf } = await import(
      "../../../../functions/lib/src/invoice/bill_triggers.js"
    )
    await tryGeneratePdf(older, { force: true })

    await test.step("Pay bank-reconciled open Rechnung under /account/bills", async () => {
      await page.goto("/account/bills")
      const payOlder = page.getByRole("button", { name: "RE-250001 online bezahlen" })
      const payNewer = page.getByRole("button", { name: "RE-250002 online bezahlen" })
      await expect(payOlder).toBeEnabled({ timeout: 15_000 })
      await expect(payNewer).toHaveAttribute("aria-disabled", "true")
      await recordUiStep(
        page,
        "BIL-J4",
        steps,
        "Account Rechnungen (Coverage Gate)",
        "Older invoice RE-250001 (before reconciledUntil) is payable online; newer RE-250002 is locked against double payment.",
      )

      await payOlder.click()
      const billTx = await arriveAtWallee(page)
      await returnFromWallee(page, billTx, "FULFILL")
      await expect(page.getByTestId("bills").getByText(/^Bezahlt/)).toBeVisible({
        timeout: 20_000,
      })
      await recordUiStep(
        page,
        "BIL-J4",
        steps,
        "Open Rechnung Settled Online",
        "RE-250001 marks paidVia=wallee_web while keeping its committed Rechnung document & PDF unchanged.",
      )
    })

    const paidInvoiceArtifact = await collectBillDeliverable(
      older,
      "2. Retrospectively Paid Rechnung (Original PDF Preserved)",
      { expectMail: false },
    )

    journeys.push({
      id: "BIL-J4",
      title: "Own Device · Online Payment",
      actorAndChannel: "Signed-In User · Own Device (Checkout & /account/bills)",
      invariantsCovered: ["BIL-INV-1", "BIL-INV-5"],
      summary:
        "Pays a visit via Wallee Payment Page (minting a Quittung) and settles a reconciled open Rechnung under /account/bills.",
      steps,
      deliverables: [visitQuittung, paidInvoiceArtifact],
    })
  })
})
