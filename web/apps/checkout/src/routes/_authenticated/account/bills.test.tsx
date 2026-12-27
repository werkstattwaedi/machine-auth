// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { act, render, screen, waitFor, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { type ReactNode } from "react"
import { FirebaseProvider, type FirebaseServices } from "@modules/lib/firebase-context"
import { FakeFirestore } from "@modules/test/fake-firestore"
import { Timestamp } from "firebase/firestore"
import { PAYMENT_APPROVED } from "@/components/checkout/payment-methods"
import { paymentPage } from "@/lib/online-payment"

// ── Mocks ──────────────────────────────────────────────────────────────

let fakeDb: FakeFirestore

// Capture the component passed to createFileRoute
let CapturedComponent: (() => React.JSX.Element) | null = null
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: { component: () => React.JSX.Element }) => {
    CapturedComponent = opts.component
    return { ...opts, useSearch: () => ({ paid: returnedBill }) }
  },
  useNavigate: () => mockNavigate,
}))
let returnedBill: string | undefined
const mockNavigate = vi.fn()
let webMethods = ["rechnung"]
vi.mock("@/lib/payment-config", () => ({
  get paymentMethodConfig() {
    return { kiosk: ["rechnung"], web: webMethods }
  },
}))

// Mock auth
const mockUserDoc = {
  id: "user1",
  name: "Max Muster",
  firstName: "Max",
  lastName: "Muster",
  email: "max@test.com",
  roles: [],
  permissions: [],
  userType: "erwachsen",
  billingAddress: null,
}

let mockAuthReturn: Record<string, unknown> = {
  user: { uid: "user1" },
  userDoc: mockUserDoc,
  userDocLoading: false,
  loading: false,
  isAdmin: false,
}

vi.mock("@modules/lib/auth", () => ({
  useAuth: () => mockAuthReturn,
}))

// Per-test error injection: map collection path -> error to deliver instead
// of a snapshot. Used to simulate permission-denied on `bills`.
const errorPaths = new Map<string, Error>()

// Mock firebase/firestore — redirect to FakeFirestore
vi.mock("firebase/firestore", async () => {
  const actual = await vi.importActual<typeof import("firebase/firestore")>("firebase/firestore")
  return {
    ...actual,
    collection: (...args: unknown[]) => {
      const path = args[1] as string
      return fakeDb.collection(path)
    },
    doc: (...args: unknown[]) => {
      const segments = (args as unknown[]).slice(1) as string[]
      return fakeDb.doc(...segments)
    },
    query: (_ref: unknown, ...constraints: unknown[]) => {
      const ref = _ref as { path: string }
      return {
        type: "query",
        collectionPath: ref.path,
        constraints: constraints as { kind: string }[],
      }
    },
    onSnapshot: (
      refOrQuery: { type: string; path?: string; collectionPath?: string; constraints?: unknown[] },
      onNext: (snap: unknown) => void,
      onError?: (err: Error) => void,
    ) => {
      try {
        if (refOrQuery.type === "document") {
          return fakeDb.onSnapshotDoc(
            refOrQuery as ReturnType<FakeFirestore["doc"]>,
            onNext as Parameters<FakeFirestore["onSnapshotDoc"]>[1],
          )
        }
        const path = refOrQuery.collectionPath ?? refOrQuery.path ?? ""
        const injected = errorPaths.get(path)
        if (injected) {
          // Fire asynchronously so the hook's initial loading state is set first,
          // matching real Firestore behaviour.
          queueMicrotask(() => onError?.(injected))
          return () => {}
        }
        const constraints = (refOrQuery as { constraints?: unknown[] }).constraints ?? []
        return fakeDb.onSnapshotCollection(
          fakeDb.collection(path),
          constraints as Parameters<FakeFirestore["onSnapshotCollection"]>[1],
          onNext as Parameters<FakeFirestore["onSnapshotCollection"]>[2],
        )
      } catch (err) {
        onError?.(err as Error)
        return () => {}
      }
    },
    where: (field: string, op: string, value: unknown) => ({
      kind: "where",
      field,
      op,
      value,
    }),
    orderBy: (field: string, direction: string = "asc") => ({
      kind: "orderBy",
      field,
      direction,
    }),
  }
})

// Mock firebase/functions (getFunctions for the firebase init path) and the
// grouped-callable client used by the download button.
const mockCallable = vi.fn()
vi.mock("firebase/functions", () => ({
  httpsCallable: () => mockCallable,
  getFunctions: () => ({}),
}))
vi.mock("@modules/lib/rpc", () => ({
  rpcCallable: () => mockCallable,
  reportRpcError: vi.fn(),
}))

// Mock sonner
const mockToastError = vi.fn()
vi.mock("sonner", () => ({
  toast: { error: mockToastError },
}))

// Import the module after mocks — this triggers createFileRoute and captures the component
await import("./bills")

// ── Test helpers ───────────────────────────────────────────────────────

function Wrapper({ children }: { children: ReactNode }) {
  const services: FirebaseServices = {
    db: {} as FirebaseServices["db"],
    auth: {} as FirebaseServices["auth"],
    functions: {} as FirebaseServices["functions"],
  }
  return <FirebaseProvider value={services}>{children}</FirebaseProvider>
}

function renderBillsPage() {
  const Component = CapturedComponent!
  return render(<Component />, { wrapper: Wrapper })
}

// ── Tests ──────────────────────────────────────────────────────────────

describe("paying an open bill online (ADR-0056)", () => {
  const openPage = vi.spyOn(paymentPage, "open").mockImplementation(() => {})
  const openBill = (id: string, created: string, more: object = {}) =>
    fakeDb.setDoc(fakeDb.doc("bills", id), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 420,
      amount: 30,
      currency: "CHF",
      storagePath: null,
      created: Timestamp.fromDate(new Date(created)),
      paidAt: null,
      paidVia: null,
      paymentMethod: "rechnung",
      ...more,
    })
  const answers = (status: string) => mockCallable.mockResolvedValue({ data: { status } })
  const payButton = () => screen.findByRole("button", { name: /online bezahlen/ })

  beforeEach(() => {
    fakeDb = new FakeFirestore()
    mockCallable.mockReset()
    mockToastError.mockReset()
    mockNavigate.mockReset()
    openPage.mockClear()
    returnedBill = undefined
    webMethods = ["rechnung", "wallee_web"]
    mockAuthReturn = {
      user: { uid: "user1" },
      userDoc: mockUserDoc,
      userDocLoading: false,
      loading: false,
      sessionKind: "real",
    }
    fakeDb.setDoc(fakeDb.doc("config", "flags"), { values: { walleeWeb: true } })
    fakeDb.setDoc(fakeDb.doc("config", "paymentImport"), {
      reconciledUntil: Timestamp.fromDate(new Date("2026-12-10")),
    })
  })
  afterEach(cleanup)

  it("leaves for Wallee's page, once", async () => {
    openBill("b1", "2026-12-01")
    mockCallable.mockResolvedValue({
      data: { status: "redirect", paymentUrl: "https://pay.example/1" },
    })
    renderBillsPage()
    await userEvent.dblClick(await payButton())
    await waitFor(() => expect(openPage).toHaveBeenCalledWith("https://pay.example/1"))
    expect(mockCallable).toHaveBeenCalledExactlyOnceWith({ billId: "b1" })

    // The browser's Back brings the page out of its cache as it was left.
    answers("pending")
    act(() => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
    })
    expect(await payButton()).toBeEnabled()
  })

  it.each([
    ["newer than the last import", "2026-12-15", "rechnung"],
    ["maybe already paid through RaiseNow", "2026-12-01", "raisenow"],
  ])("a bill %s can't be paid, and says why on a tap", async (_name, created, paymentMethod) => {
    openBill("b1", created, { paymentMethod })
    renderBillsPage()
    const button = await payButton()
    expect(button).toHaveAttribute("aria-disabled", "true")
    expect(button).toHaveAccessibleDescription()
    await userEvent.click(button)
    expect(await screen.findByRole("tooltip")).toBeInTheDocument()
    expect(mockCallable).not.toHaveBeenCalled()
  })

  it.each([
    ["the method is switched off", () => (webMethods = ["rechnung"])],
    ["at the kiosk", () => (mockAuthReturn.sessionKind = "tag")],
  ])("%s: only the status", async (_name, arrange) => {
    arrange()
    openBill("b1", "2026-12-01")
    renderBillsPage()
    expect(await screen.findByTestId("bills")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /online bezahlen/ })).toBeNull()
  })

  it("the feature flag follows live, without reloading the list", async () => {
    fakeDb.setDoc(fakeDb.doc("config", "flags"), { values: { walleeWeb: false } })
    openBill("b1", "2026-12-01")
    renderBillsPage()
    const list = await screen.findByTestId("bills")
    expect(screen.queryByRole("button", { name: /online bezahlen/ })).toBeNull()
    act(() => fakeDb.setDoc(fakeDb.doc("config", "flags"), { values: { walleeWeb: true } }))
    expect(await payButton()).toBeEnabled()
    // The same element: a spinner in between would have replaced it.
    expect(screen.getByTestId("bills")).toBe(list)
  })

  it("nothing to pay on paid, cancelled and collected bills", async () => {
    openBill("paid", "2026-12-01", { paidAt: new Date(), paidVia: "wallee_web" })
    openBill("cancelled", "2026-12-01", { cancelledAt: new Date() })
    openBill("beleg", "2026-12-01", { paymentMethod: "monthly", document: "beleg" })
    renderBillsPage()
    expect(await screen.findByTestId("bills")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /online bezahlen/ })).toBeNull()
  })

  it("on return the row waits for the server, then says it is paid", async () => {
    openBill("b1", "2026-12-01")
    returnedBill = "b1"
    let answer: (value: object) => void = () => {}
    mockCallable.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    renderBillsPage()
    expect(await screen.findByRole("status")).toBeInTheDocument()
    expect(screen.queryByText("Bezahlt (Online)")).toBeNull()
    expect(mockCallable).toHaveBeenCalledWith({ billId: "b1" })
    await act(async () => answer({ data: { status: "paid" } }))
    expect(await screen.findByText("Bezahlt (Online)")).toBeInTheDocument()
  })

  it("a failed payment can be tried again", async () => {
    openBill("b1", "2026-12-01")
    returnedBill = "b1"
    answers("failed")
    renderBillsPage()
    // The result is said, so a reload needn't ask for it again.
    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith({
        to: "/account/bills",
        search: {},
        replace: true,
      }),
    )
    expect(await payButton()).toBeEnabled()
    expect(screen.getByRole("status")).toBeInTheDocument()
  })

  it("somebody else's bill in the address asks nothing", async () => {
    openBill("b1", "2026-12-01")
    returnedBill = "other"
    renderBillsPage()
    expect(await payButton()).toBeEnabled()
    expect(mockCallable).not.toHaveBeenCalled()
  })

  it("a refusal is told, and the bill can be paid again", async () => {
    openBill("b1", "2026-12-01")
    mockCallable.mockRejectedValue(
      Object.assign(new Error("Grund"), { code: "functions/failed-precondition" }),
    )
    renderBillsPage()
    await userEvent.click(await payButton())
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Grund"))
    expect(await payButton()).toBeEnabled()
  })
})

describe("Bills page", () => {
  beforeEach(() => {
    fakeDb = new FakeFirestore()
    mockCallable.mockReset()
    mockToastError.mockReset()
    errorPaths.clear()
    sessionStorage.clear()
    returnedBill = undefined
    webMethods = ["rechnung"]
    mockNavigate.mockReset()
    mockAuthReturn = {
      user: { uid: "user1" },
      userDoc: mockUserDoc,
      userDocLoading: false,
      loading: false,
      isAdmin: false,
    }
  })

  afterEach(() => {
    cleanup()
  })

  it("captures the route component", () => {
    expect(CapturedComponent).toBeTypeOf("function")
  })

  it("shows empty state when no bills exist", async () => {
    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Rechnungen" })).toBeInTheDocument()
    })
    expect(screen.getByText("Keine Rechnungen")).toBeInTheDocument()
  })

  it("shows account error when userDoc is missing", () => {
    mockAuthReturn = {
      user: null,
      userDoc: null,
      userDocLoading: false,
      loading: false,
      isAdmin: false,
    }

    renderBillsPage()

    expect(screen.getByText("Konto nicht gefunden")).toBeInTheDocument()
  })

  it("shows loading state while userDoc is loading", () => {
    mockAuthReturn = {
      user: null,
      userDoc: null,
      userDocLoading: true,
      loading: true,
      isAdmin: false,
    }

    renderBillsPage()

    expect(screen.queryByText("Konto nicht gefunden")).not.toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Rechnungen" })).not.toBeInTheDocument()
  })

  it("renders bills with reference number and paid status", async () => {
    fakeDb.setDoc(fakeDb.doc("bills", "bill1"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 420,
      amount: 75.5,
      currency: "CHF",
      storagePath: "invoices/bill1.pdf",
      created: new Date("2025-06-15"),
      paidAt: new Date("2025-06-20"),
      paidVia: "raisenow",
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("RE-000042")).toBeInTheDocument()
    })
    expect(screen.getByText("Bezahlt (TWINT)")).toBeInTheDocument()
  })

  it("renders a cancelled bill as 'Storniert' and keeps it out of the open total (ADR-0042)", async () => {
    fakeDb.setDoc(fakeDb.doc("bills", "bill-cancelled"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 420,
      amount: 75.5,
      currency: "CHF",
      storagePath: "invoices/bill-cancelled.pdf",
      created: new Date(),
      paidAt: null,
      paidVia: null,
      cancelledAt: new Date(),
      cancellationReason: "Falsch erfasst",
    })
    fakeDb.setDoc(fakeDb.doc("bills", "bill-open"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 421,
      amount: 10,
      currency: "CHF",
      storagePath: null,
      created: new Date(),
      paidAt: null,
      paidVia: null,
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("Storniert")).toBeInTheDocument()
    })
    // The cancelled original and the open re-issue are both listed.
    expect(screen.getByText("RE-000042")).toBeInTheDocument()
    expect(screen.getByText("RE-000042-1")).toBeInTheDocument()
    // Only the open bill counts: CHF 10.00, not 85.50.
    expect(screen.queryByText(/85[.,]50/)).toBeNull()
  })

  it("renders unpaid bill with 'Offen' badge", async () => {

    fakeDb.setDoc(fakeDb.doc("bills", "bill2"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 100,
      amount: 30,
      currency: "CHF",
      storagePath: "invoices/bill2.pdf",
      created: new Date("2025-07-01"),
      paidAt: null,
      paidVia: null,
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("RE-000010")).toBeInTheDocument()
    })
    // The tile, the filter and the row.
    expect(screen.getAllByText("Offen")).toHaveLength(3)
  })

  it("renders a Beleg with a BL-… reference and a 'Beleg' badge, not 'Offen' (#405)", async () => {
    // A Sammelrechnung per-visit Beleg has kind: "beleg" and paidAt: null
    // permanently. It must render as "BL-…" with a neutral "Beleg" badge —
    // not "RE-…" / "Offen", which would imply a payable invoice.
    fakeDb.setDoc(fakeDb.doc("bills", "bill-beleg"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 230,
      amount: 18,
      currency: "CHF",
      storagePath: "invoices/bill-beleg.pdf",
      created: new Date("2025-07-05"),
      paidAt: null,
      paidVia: null,
      kind: "beleg",
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("BL-000023")).toBeInTheDocument()
    })
    // Reference uses the Beleg prefix, never the invoice prefix.
    expect(screen.queryByText("RE-000023")).not.toBeInTheDocument()
    // Neutral "Beleg" badge instead of the payable "Offen" status.
    expect(screen.getByText("Beleg")).toBeInTheDocument()
    // A Beleg is not payable: the "Offen" stat shows CHF 0.00 (the only
    // bill is a Beleg, which must not be counted). Note "Offen" the word
    // still appears as the stat-card label and the filter pill, so we
    // assert on the excluded amount rather than the label text.
    const offenCard = screen
      .getByText("Offen", { selector: "span" })
      .closest("div") as HTMLElement
    expect(offenCard.textContent).toMatch(/CHF\s*0\.00/)
    // The bill amount (CHF 18) appears in its row but must NOT have been
    // summed into the "Offen" total.
    expect(offenCard.textContent).not.toMatch(/18/)
  })

  const seedVisit = (id: string, workshops: string[], over: object = {}) =>
    fakeDb.setDoc(fakeDb.doc("checkouts", id), {
      userId: fakeDb.doc("users", "user1"),
      status: "closed",
      created: new Date(),
      closedAt: new Date(),
      workshopsVisited: workshops,
      ...over,
    })
  const seedBill = (id: string, referenceNumber: number, amount: number, over: object = {}) =>
    fakeDb.setDoc(fakeDb.doc("bills", id), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber,
      amount,
      currency: "CHF",
      storagePath: null,
      created: new Date(),
      paidAt: null,
      paidVia: null,
      ...over,
    })
  const beleg = { document: "beleg", paymentMethod: "monthly" }

  it("folds collected Belege under their Sammelrechnung and counts them once", async () => {
    const user = userEvent.setup()
    seedVisit("co1", ["holz", "metall"])
    seedBill("sr", 1000, 50, { document: "sammelrechnung", paymentMethod: "rechnung" })
    seedBill("bl1", 900, 50, {
      ...beleg,
      checkouts: [fakeDb.doc("checkouts", "co1")],
      aggregatedIntoBillRef: fakeDb.doc("bills", "sr"),
    })
    renderBillsPage()

    const toggle = await screen.findByRole("button", { name: /Sammelrechnung/ })
    expect(screen.queryByText("BL-000090")).not.toBeInTheDocument()
    await user.click(toggle)
    expect(screen.getByText("BL-000090")).toBeInTheDocument()
    expect(screen.getByText("Holz, Metall")).toBeInTheDocument()
    // Neither tile adds the Beleg on top of the bill that charges it.
    expect(screen.queryByText(/100\.00/)).not.toBeInTheDocument()
  })

  it("collects waiting Belege under the next Sammelrechnung, outside the open ones", async () => {
    const user = userEvent.setup()
    seedBill("bl1", 900, 25, beleg)
    seedBill("bl2", 910, 31.5, beleg)
    renderBillsPage()

    const upcoming = await screen.findByTestId("upcoming-sammelrechnung")
    expect(upcoming.textContent).toMatch(/56\.50/)
    expect(upcoming).toHaveTextContent("BL-000090")
    await user.click(screen.getByRole("button", { name: "Offen" }))
    expect(screen.queryByTestId("upcoming-sammelrechnung")).not.toBeInTheDocument()
  })

  it("calls a free visit paid, without a channel", async () => {
    seedBill("free", 1000, 0, { document: "beleg", paymentMethod: null, paidAt: new Date(), paidVia: "free" })
    renderBillsPage()
    const row = await screen.findByTestId("bills")
    expect(row).toHaveTextContent("Bezahlt")
    expect(row).not.toHaveTextContent("free")
  })

  it("recognises an old Sammelrechnung that collected a single visit", async () => {
    seedVisit("co1", ["holz"])
    const checkouts = [fakeDb.doc("checkouts", "co1")]
    seedBill("old", 1000, 20, { document: "rechnung", paymentMethod: "rechnung", checkouts })
    seedBill("bl", 900, 20, {
      ...beleg,
      checkouts,
      aggregatedIntoBillRef: fakeDb.doc("bills", "old"),
    })
    renderBillsPage()
    expect(await screen.findByRole("button", { name: /Sammelrechnung/ })).toBeInTheDocument()
    expect(screen.queryByText("Holz")).not.toBeInTheDocument()
  })

  it("dates the next Sammelrechnung by the month its Belege are from", async () => {
    seedBill("bl", 900, 20, { ...beleg, created: new Date(2026, 11, 20) })
    renderBillsPage()
    expect(await screen.findByTestId("upcoming-sammelrechnung")).toHaveTextContent("1. Januar")
  })

  it("names a membership bill, bought or renewed", async () => {
    mockAuthReturn = {
      ...mockAuthReturn,
      userDoc: { ...mockUserDoc, activeMembership: "m1" },
    }
    fakeDb.setDoc(fakeDb.doc("memberships", "m1"), {
      paymentCheckouts: [fakeDb.doc("checkouts", "co-m")],
    })
    seedVisit("co-m", [])
    seedBill("bought", 1000, 50, { checkouts: [fakeDb.doc("checkouts", "co-m")] })
    seedBill("renewed", 1010, 50, { source: "membership-renewal" })
    renderBillsPage()

    await waitFor(() => expect(screen.getAllByText("Mitgliedschaft")).toHaveLength(2))
  })

  it("lists a visit whose payment is approved (#812, ACC-6)", async () => {
    seedVisit("co-await", ["holz"], {
      status: "awaiting_payment",
      closedAt: undefined,
      terminalApproval: { attempt: 2, reportedAt: new Date() },
      terminalAttempts: {
        "1": { amount: 20, reference: "P-co-await-1" },
        "2": { amount: 32.5, reference: "P-co-await-2" },
      },
    })
    renderBillsPage()

    expect(await screen.findByTestId("awaiting-payment")).toHaveTextContent(PAYMENT_APPROVED)
    // The approved attempt's amount, not an earlier one's.
    expect(screen.getByText(/CHF\s*32\.50/)).toBeInTheDocument()
  })

  it("download button calls getInvoiceDownloadUrl and triggers anchor click", async () => {
    const user = userEvent.setup()
    mockCallable.mockResolvedValue({ data: { url: "https://example.com/invoice.pdf" } })
    // The fix replaces window.open(..., "_blank") — blocked by popup blockers
    // after an await — with a synthetic anchor click. Spy on the click and
    // explicitly assert window.open was NOT used.
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null)
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function mockClick(this: HTMLAnchorElement) {
        // Capture the anchor so the test can assert on its href.
        ;(clickSpy as unknown as { clickedAnchor?: HTMLAnchorElement }).clickedAnchor = this
      })

    fakeDb.setDoc(fakeDb.doc("bills", "bill3"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 50,
      amount: 100,
      currency: "CHF",
      storagePath: "invoices/bill3.pdf",
      created: new Date("2025-07-15"),
      paidAt: null,
      paidVia: null,
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("RE-000005")).toBeInTheDocument()
    })

    const downloadBtn = screen.getAllByRole("button", {
      name: "PDF herunterladen",
    })[0]
    await user.click(downloadBtn)

    await waitFor(() => {
      expect(mockCallable).toHaveBeenCalledWith({ billId: "bill3" })
    })
    await waitFor(() => {
      expect(clickSpy).toHaveBeenCalledTimes(1)
    })

    const clickedAnchor = (clickSpy as unknown as {
      clickedAnchor?: HTMLAnchorElement
    }).clickedAnchor
    expect(clickedAnchor).toBeInstanceOf(HTMLAnchorElement)
    expect(clickedAnchor!.href).toBe("https://example.com/invoice.pdf")
    expect(openSpy).not.toHaveBeenCalled()

    clickSpy.mockRestore()
    openSpy.mockRestore()
  })

  it("download button shows error toast on failure", async () => {
    const user = userEvent.setup()
    mockCallable.mockRejectedValue(new Error("network error"))

    fakeDb.setDoc(fakeDb.doc("bills", "bill4"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 70,
      amount: 50,
      currency: "CHF",
      storagePath: "invoices/bill4.pdf",
      created: new Date("2025-08-01"),
      paidAt: null,
      paidVia: null,
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("RE-000007")).toBeInTheDocument()
    })

    const downloadBtn = screen.getAllByRole("button", {
      name: "PDF herunterladen",
    })[0]
    await user.click(downloadBtn)

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("PDF konnte nicht geladen werden.")
    })
  })

  it("shows <QueryError> when bills collection fails and hides the empty state", async () => {
    const err = Object.assign(new Error("Missing or insufficient permissions."), {
      code: "permission-denied",
    })
    errorPaths.set("bills", err)

    renderBillsPage()

    // The QueryError component renders the session ID and the alert role.
    await waitFor(() => {
      expect(
        screen.getByText("Beim Laden ist ein Fehler aufgetreten."),
      ).toBeInTheDocument()
    })
    expect(screen.getByText(/Fehler-ID:/)).toBeInTheDocument()
    // The silently-empty state that the bug reporter saw must no longer
    // appear when the query itself errored.
    expect(screen.queryByText("Keine Rechnungen")).not.toBeInTheDocument()
  })

  it("does not show download button when storagePath is null", async () => {
    fakeDb.setDoc(fakeDb.doc("bills", "bill5"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 990,
      amount: 20,
      currency: "CHF",
      storagePath: null,
      created: new Date("2025-09-01"),
      paidAt: null,
      paidVia: null,
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("RE-000099")).toBeInTheDocument()
    })

    expect(
      screen.queryAllByRole("button", { name: "PDF herunterladen" }),
    ).toHaveLength(0)
  })

  it("does not show the download button in a kiosk session, even when the PDF exists", async () => {
    mockAuthReturn = { ...mockAuthReturn, sessionKind: "tag" }
    fakeDb.setDoc(fakeDb.doc("bills", "bill6"), {
      userId: fakeDb.doc("users", "user1"),
      checkouts: [],
      referenceNumber: 980,
      amount: 20,
      currency: "CHF",
      storagePath: "invoices/bill6.pdf",
      created: new Date("2025-09-01"),
      paidAt: null,
      paidVia: null,
    })

    renderBillsPage()

    await waitFor(() => {
      expect(screen.getByText("RE-000098")).toBeInTheDocument()
    })

    expect(
      screen.queryAllByRole("button", { name: "PDF herunterladen" }),
    ).toHaveLength(0)
  })
})
