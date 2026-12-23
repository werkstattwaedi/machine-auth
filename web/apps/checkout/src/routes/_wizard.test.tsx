// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Wizard chrome — leaving Bezahlen through the step indicator (CHK-59) is
 * its "Zurück": a terminal still waiting for a card is stopped first, so
 * nobody can pay for a checkout the kiosk has already moved on from.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"

let Layout: (() => React.JSX.Element) | null = null
const mockNavigate = vi.fn()
let pathname = "/checkout"
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: { component: () => React.JSX.Element }) => {
    Layout = opts.component
    return { ...opts, fullPath: "/", useSearch: () => ({ kiosk: "" }) }
  },
  Outlet: () => null,
  useLocation: () => ({ pathname }),
  useNavigate: () => mockNavigate,
}))

vi.mock("firebase/auth", () => ({ signOut: vi.fn() }))
vi.mock("@modules/lib/auth", () => ({
  useAuth: () => ({ user: null, userDoc: null, loading: false, sessionKind: null }),
  isProfileComplete: () => true,
}))
vi.mock("@modules/lib/firebase-context", () => ({
  useFirebaseAuth: () => ({ currentUser: null }),
}))
vi.mock("@modules/lib/workshop-config", () => ({
  usePricingConfig: () => ({ data: {}, loading: false, configError: null }),
}))
vi.mock("@modules/lib/token-auth", () => ({
  subscribeKioskSession: () => () => {},
  getKioskTokenUser: () => null,
}))

const mockContext = vi.fn()
vi.mock("@/components/checkout/wizard-context", () => ({
  WizardProvider: ({ children }: { children: React.ReactNode }) => children,
  useWizardContext: () => mockContext(),
}))

// The rest of the chrome has its own tests.
const nothing = () => null
vi.mock("@/components/checkout/use-shown-email", () => ({ useShownEmail: () => (e: string) => e }))
vi.mock("@/components/checkout/stale-checkout-banner", () => ({ StaleCheckoutBanner: nothing }))
vi.mock("@/components/checkout/legacy-redirect-banner", () => ({ LegacyRedirectBanner: nothing }))
vi.mock("@/components/checkout/start-over-confirm", () => ({ StartOverConfirm: nothing }))
vi.mock("@/components/checkout/start-over-menu-entry", () => ({ useStartOverMenuEntry: () => null }))
vi.mock("@/components/checkout/kiosk-inactivity-watcher", () => ({ KioskInactivityWatcher: nothing }))
vi.mock("@/components/checkout/no-checkout-gate", () => ({ NoCheckoutGate: () => <div data-testid="gate" /> }))
vi.mock("@/components/account/welcome-onboarding", () => ({ WelcomeOnboarding: nothing }))
vi.mock("@/components/account/kiosk-welcome-onboarding", () => ({ KioskWelcomeOnboarding: nothing }))
vi.mock("@/components/checkout/tag-auth-overlay", () => ({ TagAuthOverlay: nothing }))
vi.mock("@/components/checkout/tag-visit-redirect", () => ({ TagVisitRedirect: nothing }))
vi.mock("@/components/checkout/badge-offer-coordinator", () => ({ BadgeOfferCoordinator: nothing }))
vi.mock("@/components/account/account-menu", () => ({ AccountMenu: nothing }))
vi.mock("@modules/components/app-header/app-header", () => ({ AppHeader: nothing }))
vi.mock("@modules/components/app-header/app-menu", () => ({ AppMenu: nothing }))

beforeAll(async () => {
  await import("./_wizard")
})
afterEach(() => {
  cleanup()
  mockNavigate.mockReset()
  pathname = "/checkout"
})

function renderAtTerminal(phase: string) {
  let stopped = () => {}
  const ctx = {
    openCheckout: { id: "c1" },
    pendingCheckout: false,
    paymentData: null,
    paymentChoice: "wallee_terminal",
    setPaymentChoice: vi.fn(),
    clearPayment: vi.fn(),
    submitting: false,
    terminal: { phase },
    abortTerminalPayment: vi.fn(
      () => new Promise<void>((resolve) => (stopped = resolve)),
    ),
    kiosk: true,
  }
  mockContext.mockReturnValue(ctx)
  const Component = Layout!
  render(<Component />)
  return { ctx, terminalStopped: () => act(async () => stopped()) }
}

const step = (name: string) =>
  screen.getByRole("button", { name }) as HTMLButtonElement

describe("leaving a payment terminal through the step indicator", () => {
  it("stops a waiting terminal before it navigates", async () => {
    const { ctx, terminalStopped } = renderAtTerminal("waiting")
    fireEvent.click(step("Besuch"))
    expect(ctx.abortTerminalPayment).toHaveBeenCalledTimes(1)
    expect(mockNavigate).not.toHaveBeenCalled()

    await terminalStopped()
    expect(ctx.setPaymentChoice).toHaveBeenCalledWith(null)
    expect(mockNavigate).toHaveBeenCalledWith({
      to: "/checkin",
      search: { kiosk: "" },
    })
  })

  it.each(["processing", "checking", "approved"])(
    "leads nowhere while the payment is %s",
    (phase) => {
      const { ctx } = renderAtTerminal(phase)
      for (const name of ["Besuch", "Material", "Check Out"]) {
        expect(step(name).disabled).toBe(true)
        fireEvent.click(step(name))
      }
      expect(ctx.abortTerminalPayment).not.toHaveBeenCalled()
      expect(mockNavigate).not.toHaveBeenCalled()
    },
  )
})

describe("online payment (ADR-0056)", () => {
  function renderWith(webPayment: object | null, openCheckout: object | null = null) {
    const ctx = {
      openCheckout,
      pendingCheckout: false,
      paymentData: null,
      paymentChoice: null,
      setPaymentChoice: vi.fn(),
      clearPayment: vi.fn(),
      submitting: false,
      terminal: null,
      webPayment,
      webPaymentShown: !!webPayment && (webPayment as { phase: string }).phase !== "starting",
      clearWebPayment: vi.fn(),
      forgetWebPayment: vi.fn(),
      kiosk: false,
    }
    mockContext.mockReturnValue(ctx)
    const Component = Layout!
    return { ctx, view: render(<Component />), Component }
  }

  it.each(["checking", "paid", "failed", "pending", "elsewhere", "starting"])(
    "%s holds the page although the visit is closed",
    (phase) => {
      renderWith({ phase })
      expect(screen.queryByTestId("gate")).toBeNull()
    },
  )

  it("without one there is no visit to show", () => {
    renderWith(null)
    expect(screen.getByTestId("gate")).toBeTruthy()
  })

  it("only a failed or unanswered one leads back to the visit", async () => {
    for (const phase of ["checking", "pending", "paid"]) {
      renderWith({ phase }, { id: "c1" })
      expect(step("Material").disabled).toBe(true)
      cleanup()
    }
    for (const phase of ["failed", "unreachable"]) {
      mockNavigate.mockClear()
      const { ctx } = renderWith({ phase }, { id: "c1" })
      await act(async () => fireEvent.click(step("Material")))
      expect(ctx.clearWebPayment).toHaveBeenCalled()
      expect(mockNavigate).toHaveBeenCalledWith({ to: "/visit", search: {} })
      cleanup()
    }
  })

  it("is forgotten on leaving Check Out, not on arriving there", () => {
    pathname = "/checkin"
    const { ctx, view, Component } = renderWith({ phase: "paid" })
    pathname = "/checkout"
    view.rerender(<Component />)
    expect(ctx.forgetWebPayment).not.toHaveBeenCalled()
    pathname = "/checkin"
    view.rerender(<Component />)
    expect(ctx.forgetWebPayment).toHaveBeenCalledOnce()
    // Clearing navigates back to /checkout.
    expect(ctx.clearWebPayment).not.toHaveBeenCalled()
  })
})
