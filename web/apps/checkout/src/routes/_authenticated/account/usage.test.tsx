// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, waitFor, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { type ReactNode } from "react"
import { FirebaseProvider, type FirebaseServices } from "@modules/lib/firebase-context"
import { FakeFirestore } from "@modules/test/fake-firestore"

// ── Mocks ──────────────────────────────────────────────────────────────

let fakeDb: FakeFirestore

// Capture the component passed to createFileRoute
let CapturedComponent: (() => React.JSX.Element) | null = null
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: { component: () => React.JSX.Element }) => {
    CapturedComponent = opts.component
    return opts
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
}))

// Mock sonner
const mockToastError = vi.fn()
vi.mock("sonner", () => ({
  toast: { error: mockToastError },
}))

// Import the module after mocks — this triggers createFileRoute and captures the component
await import("./usage")

// ── Test helpers ───────────────────────────────────────────────────────

function Wrapper({ children }: { children: ReactNode }) {
  const services: FirebaseServices = {
    db: {} as FirebaseServices["db"],
    auth: {} as FirebaseServices["auth"],
    functions: {} as FirebaseServices["functions"],
  }
  return <FirebaseProvider value={services}>{children}</FirebaseProvider>
}

function renderUsagePage() {
  const Component = CapturedComponent!
  return render(<Component />, { wrapper: Wrapper })
}

// Radix Tooltip (used by the "Letzter Besuch" stat card) positions its
// content with Floating UI, which needs a few browser APIs jsdom omits.
// Stub the minimum so the tooltip can open under test.
beforeEach(() => {
  if (!("ResizeObserver" in globalThis)) {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
  }
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.setPointerCapture = () => {}
    Element.prototype.releasePointerCapture = () => {}
  }
})

// ── Tests ──────────────────────────────────────────────────────────────

describe("Usage page", () => {
  beforeEach(() => {
    fakeDb = new FakeFirestore()
    mockCallable.mockReset()
    mockToastError.mockReset()
    errorPaths.clear()
    sessionStorage.clear()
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
    renderUsagePage()

    await waitFor(() => {
      expect(screen.getByText("Nutzungsverlauf")).toBeInTheDocument()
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

    renderUsagePage()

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

    renderUsagePage()

    expect(screen.queryByText("Konto nicht gefunden")).not.toBeInTheDocument()
    expect(screen.queryByText("Nutzungsverlauf")).not.toBeInTheDocument()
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

    renderUsagePage()

    // Both the mobile <ul> and desktop <table> layouts render in the DOM
    // (CSS visibility-only); JSDOM doesn't apply media queries, so the
    // bill text appears twice. Issue #215 fix.
    await waitFor(() => {
      expect(screen.getAllByText("RE-000042").length).toBeGreaterThan(0)
    })
    expect(screen.getAllByText("Bezahlt (TWINT)").length).toBeGreaterThan(0)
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

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getAllByText("Storniert").length).toBeGreaterThan(0)
    })
    // The cancelled original and the open re-issue are both listed.
    expect(screen.getAllByText("RE-000042").length).toBeGreaterThan(0)
    expect(screen.getAllByText("RE-000042-1").length).toBeGreaterThan(0)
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

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getAllByText("RE-000010").length).toBeGreaterThan(0)
    })
    // "Offen" appears as the stat-card label and once per layout (mobile
    // + desktop) — assert at least one occurrence.
    expect(screen.getAllByText("Offen").length).toBeGreaterThan(0)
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

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getAllByText("BL-000023").length).toBeGreaterThan(0)
    })
    // Reference uses the Beleg prefix, never the invoice prefix.
    expect(screen.queryByText("RE-000023")).not.toBeInTheDocument()
    // Neutral "Beleg" badge instead of the payable "Offen" status.
    expect(screen.getAllByText("Beleg").length).toBeGreaterThan(0)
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

  it("renders closed checkouts under the Werkstatt-Besuche tab", async () => {
    const user = userEvent.setup()
    fakeDb.setDoc(fakeDb.doc("checkouts", "co1"), {
      userId: fakeDb.doc("users", "user1"),
      status: "closed",
      created: new Date("2025-06-10T14:00:00"),
      closedAt: new Date("2025-06-10T15:30:00"),
      summary: { totalPrice: 45 },
      billRef: null,
      workshopsVisited: ["holz"],
    })

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getByText("Nutzungsverlauf")).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole("button", { name: /Werkstatt-Besuche/ }),
    )
    // Both the "Letzter Besuch" stat and the session row label the workshop —
    // assert that at least one occurrence is present, plus the session amount.
    expect(screen.getAllByText("Holz").length).toBeGreaterThan(0)
    expect(screen.getByText(/CHF\s*45\.00/)).toBeInTheDocument()
    expect(screen.getByText("1 h 30 min")).toBeInTheDocument()
  })

  it("lists a visit paid at the terminal as awaiting confirmation (#812, ACC-6)", async () => {
    const user = userEvent.setup()
    fakeDb.setDoc(fakeDb.doc("checkouts", "co-await"), {
      userId: fakeDb.doc("users", "user1"),
      status: "awaiting_payment",
      created: new Date("2025-06-11T14:00:00"),
      workshopsVisited: ["holz"],
      terminalApproval: { attempt: 2, reportedAt: new Date("2025-06-11T14:45:00") },
      terminalAttempts: {
        "1": { amount: 20, reference: "P-co-await-1" },
        "2": { amount: 32.5, reference: "P-co-await-2" },
      },
    })

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getByText("Nutzungsverlauf")).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole("button", { name: /Werkstatt-Besuche/ }),
    )
    expect(screen.getByTestId("session-awaiting-payment")).toHaveTextContent(
      "Zahlung wird bestätigt",
    )
    // The approved attempt's amount, not an earlier one's.
    expect(screen.getByText(/CHF\s*32\.50/)).toBeInTheDocument()
    expect(screen.getByText("45 min")).toBeInTheDocument()
  })

  it("leaves out a visit its person cancelled (ACC-12)", async () => {
    const user = userEvent.setup()
    const visit = {
      userId: fakeDb.doc("users", "user1"),
      created: new Date("2025-06-10T14:00:00"),
      billRef: null,
    }
    fakeDb.setDoc(fakeDb.doc("checkouts", "co-closed"), {
      ...visit,
      status: "closed",
      closedAt: new Date("2025-06-10T15:30:00"),
      summary: { totalPrice: 45 },
      workshopsVisited: ["holz"],
    })
    fakeDb.setDoc(fakeDb.doc("checkouts", "co-cancelled"), {
      ...visit,
      status: "cancelled",
      cancelledAt: new Date("2025-06-10T14:05:00"),
      workshopsVisited: ["metall"],
    })

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getByText("Nutzungsverlauf")).toBeInTheDocument()
    })
    await user.click(screen.getByRole("button", { name: /Werkstatt-Besuche/ }))
    expect(screen.getAllByText("Holz").length).toBeGreaterThan(0)
    expect(screen.queryByText("Metall")).not.toBeInTheDocument()
  })

  it("shows all visited workshops as chips in the wide table row (no +N collapse)", async () => {
    const user = userEvent.setup()
    fakeDb.setDoc(fakeDb.doc("checkouts", "co-multi"), {
      userId: fakeDb.doc("users", "user1"),
      status: "closed",
      created: new Date("2025-06-10T14:00:00"),
      closedAt: new Date("2025-06-10T15:30:00"),
      summary: { totalPrice: 45 },
      billRef: null,
      workshopsVisited: ["holz", "laser", "metall"],
    })

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getByText("Nutzungsverlauf")).toBeInTheDocument()
    })
    await user.click(
      screen.getByRole("button", { name: /Werkstatt-Besuche/ }),
    )

    // The table row uses the available horizontal space and shows every
    // workshop name as its own chip — Laser and Metall must not be hidden
    // behind a "+2" collapse (issue #395).
    const sessionsTable = screen
      .getByText("Werkstatt-Besuche", { selector: "h2" })
      .closest("div.rounded-2xl") as HTMLElement
    expect(sessionsTable).not.toBeNull()
    const within = (text: string) =>
      Array.from(sessionsTable.querySelectorAll("span")).filter(
        (el) => el.textContent === text,
      )
    expect(within("Holz").length).toBeGreaterThan(0)
    expect(within("Laser").length).toBeGreaterThan(0)
    expect(within("Metall").length).toBeGreaterThan(0)
    // No collapsed "+N" indicator inside the sessions table row.
    expect(sessionsTable.textContent).not.toMatch(/\+\d/)
  })

  it("collapses the stat card to '+N' but reveals all workshops via tooltip", async () => {
    const user = userEvent.setup()
    fakeDb.setDoc(fakeDb.doc("checkouts", "co-multi2"), {
      userId: fakeDb.doc("users", "user1"),
      status: "closed",
      created: new Date("2025-06-10T14:00:00"),
      closedAt: new Date("2025-06-10T15:30:00"),
      summary: { totalPrice: 45 },
      billRef: null,
      workshopsVisited: ["holz", "laser", "metall"],
    })

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getByText("Nutzungsverlauf")).toBeInTheDocument()
    })

    // The narrow "Letzter Besuch" stat card keeps the compact "Holz +2" form.
    const trigger = screen.getByText("Holz +2")
    expect(trigger).toBeInTheDocument()

    // Focusing the collapsed label opens the Radix tooltip (keyboard-
    // accessible affordance) and reveals the full workshop list. The content
    // is rendered into a portal; assert it appears anywhere in the document.
    await user.hover(trigger)
    const tip = await screen.findByRole("tooltip")
    expect(tip).toHaveTextContent("Holz, Laser, Metall")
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

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getAllByText("RE-000005").length).toBeGreaterThan(0)
    })

    // Mobile + desktop layouts both render — pick the first download button.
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

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getAllByText("RE-000007").length).toBeGreaterThan(0)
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

    renderUsagePage()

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

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getAllByText("RE-000099").length).toBeGreaterThan(0)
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

    renderUsagePage()

    await waitFor(() => {
      expect(screen.getAllByText("RE-000098").length).toBeGreaterThan(0)
    })

    expect(
      screen.queryAllByRole("button", { name: "PDF herunterladen" }),
    ).toHaveLength(0)
  })
})
