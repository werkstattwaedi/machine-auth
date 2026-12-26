// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The Check Out route's commit (issue #750): which method goes with the
 * close, the TWINT window opened inside the click and pointed at the
 * paylink once the close answers, and the switch to the confirmation.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, cleanup, act } from "@testing-library/react"

let CapturedComponent: (() => React.JSX.Element) | null = null
const mockNavigate = vi.fn()
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: { component: () => React.JSX.Element }) => {
    CapturedComponent = opts.component
    return opts
  },
  useNavigate: () => mockNavigate,
  useLocation: () => false,
}))

const mockUseWizardContext = vi.fn()
vi.mock("@/components/checkout/wizard-context", () => ({
  useWizardContext: () => mockUseWizardContext(),
}))

let bridgeAvailable = false
let paymentConfirmed: (() => void) | null = null
const bridgeStub = {
  get available() {
    return bridgeAvailable
  },
  features: [] as string[],
  onPaymentConfirmed: (cb: () => void) => {
    paymentConfirmed = cb
    return () => {}
  },
}
let kioskMethods = ["rechnung", "monthly", "raisenow"]
let webMethods = ["rechnung", "monthly", "raisenow"]
vi.mock("@/lib/payment-config", () => ({
  get paymentMethodConfig() {
    return { kiosk: kioskMethods, web: webMethods }
  },
}))
vi.mock("@modules/lib/use-bridge", () => ({
  useBridge: () => bridgeStub,
}))

type StepProps = {
  paymentMethods: string[]
  onCommit: (choice: string) => Promise<void>
  shownEmail?: (email: string) => string
}
let stepProps: StepProps | null = null
vi.mock("@/components/checkout/step-checkout", () => ({
  StepCheckout: (props: StepProps) => {
    stepProps = props
    return <div data-testid="step-checkout" />
  },
}))
// A badge session without a code masks the addresses (ACC-10); the mask
// itself is `maskEmail`'s, tested in @oww/shared.
let maskShown = false
vi.mock("@/components/checkout/web-payment-result", () => ({
  WebPaymentResult: ({ payment }: { payment: { phase: string } }) => (
    <div data-testid="web-payment-result">{payment.phase}</div>
  ),
}))
vi.mock("@/components/checkout/use-shown-email", () => ({
  useShownEmail: () => (email: string) => (maskShown ? `masked(${email})` : email),
}))
vi.mock("@/components/checkout/payment-confirmation", () => ({
  PaymentConfirmation: ({
    choice,
    copy,
    onQrOpenChange,
  }: {
    choice: string
    copy: { email: string }
    onQrOpenChange: (open: boolean) => void
  }) => (
    <div>
      <div data-testid="confirmation">{choice}</div>
      <div data-testid="confirmation-email">{copy.email}</div>
      <button onClick={() => onQrOpenChange(true)}>qr-open</button>
      <button onClick={() => onQrOpenChange(false)}>qr-close</button>
    </div>
  ),
}))
let finishHeld: boolean | null = null
let finishSignedIn: boolean | null = null
vi.mock("@/components/checkout/checkout-finish-bar", () => ({
  CheckoutFinishBar: ({
    holdCountdown,
    signedIn,
    onFinish,
  }: {
    holdCountdown: boolean
    signedIn: boolean
    onFinish: () => void
  }) => {
    finishHeld = holdCountdown
    finishSignedIn = signedIn
    return <button onClick={onFinish}>finish</button>
  },
}))

await import("./checkout")

const PAYMENT = {
  billId: "bill-1",
  checkoutId: "co-1",
  qrBillPayload: "SPC",
  paylinkUrl: "https://pay.raisenow.io/abc",
  creditor: { iban: "", name: "", street: "", location: "" },
  reference: "",
  payerName: "",
  payerEmail: "max@test.com",
  amount: "25.00",
  currency: "CHF",
}

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    persons: [],
    isAnonymous: false,
    usageType: "regular",
    setUsageType: () => {},
    tip: 0,
    setTip: () => {},
    items: [],
    pricingConfig: null,
    membershipCatalogId: null,
    badgeCatalogId: null,
    personsDispatch: () => {},
    identifiedUserDoc: null,
    submitting: false,
    submitError: null,
    paymentChoice: null,
    setPaymentChoice: () => {},
    paymentData: null,
    kiosk: false,
    ownDevice: !overrides.kiosk,
    isMember: false,
    hasFeature: () => true,
    isAccountLoggedIn: true,
    submitCheckout: vi.fn(async () => PAYMENT),
    startOver: vi.fn(),
    ...overrides,
  }
}

function renderRoute() {
  const Component = CapturedComponent!
  return render(<Component />)
}

beforeEach(() => {
  stepProps = null
  bridgeAvailable = false
  kioskMethods = ["rechnung", "monthly", "raisenow"]
  webMethods = ["rechnung", "monthly", "raisenow"]
  bridgeStub.features = []
  delete (bridgeStub as { terminalPay?: unknown }).terminalPay
  paymentConfirmed = null
  finishHeld = null
  finishSignedIn = null
  mockNavigate.mockReset()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("Check Out route — what can't be paid yet (#872)", () => {
  it.each([{ openCheckoutLoading: true }, { pendingCheckout: true }])(
    "waits for the checkout the server has just made (%o)",
    (loading) => {
      mockUseWizardContext.mockReturnValue(ctx({ openCheckout: null, ...loading }))
      renderRoute()
      expect(stepProps).toBeNull()
      expect(mockNavigate).not.toHaveBeenCalled()
    },
  )

  it("goes back to Besuch while a person is incomplete", () => {
    mockUseWizardContext.mockReturnValue(ctx({ openCheckout: {}, rosterIncomplete: true }))
    renderRoute()
    expect(stepProps).toBeNull()
    expect(mockNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/checkin", replace: true }),
    )
  })

  it("stays once the close is under way", () => {
    mockUseWizardContext.mockReturnValue(ctx({ rosterIncomplete: true, submitting: true }))
    renderRoute()
    expect(stepProps).not.toBeNull()
  })
})

describe("Check Out route — commit (#750)", () => {
  it("closes with the chosen method; a free visit closes without one", async () => {
    const c = ctx()
    mockUseWizardContext.mockReturnValue(c)
    renderRoute()

    await stepProps!.onCommit("rechnung")
    expect(c.submitCheckout).toHaveBeenLastCalledWith("rechnung")
    await stepProps!.onCommit("free")
    expect(c.submitCheckout).toHaveBeenLastCalledWith(undefined)
  })

  it("TWINT: opens the window inside the click, then points it at the paylink", async () => {
    let answer: (data: typeof PAYMENT) => void = () => {}
    const c = ctx({
      submitCheckout: vi.fn(
        () => new Promise<typeof PAYMENT>((resolve) => (answer = resolve)),
      ),
    })
    mockUseWizardContext.mockReturnValue(c)
    const popup = {
      document: { write: vi.fn(), close: vi.fn() },
      location: { href: "" },
      opener: {} as unknown,
      close: vi.fn(),
    }
    const open = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window)
    renderRoute()

    const committing = stepProps!.onCommit("raisenow")
    // Opened before the close answered: still inside the user's click.
    expect(open).toHaveBeenCalledOnce()
    expect(c.submitCheckout).toHaveBeenCalledWith("raisenow")

    answer(PAYMENT)
    await committing
    expect(popup.location.href).toBe(PAYMENT.paylinkUrl)
    expect(popup.opener).toBeNull()
  })

  it("TWINT: a failed close shuts the blank window again", async () => {
    const c = ctx({ submitCheckout: vi.fn(async () => null) })
    mockUseWizardContext.mockReturnValue(c)
    const popup = { document: { write: vi.fn(), close: vi.fn() }, location: { href: "" }, close: vi.fn() }
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window)
    renderRoute()

    await stepProps!.onCommit("raisenow")
    expect(popup.close).toHaveBeenCalledOnce()
  })

  it("TWINT at the kiosk: no blank window; the paylink opens after the close (overlay)", async () => {
    bridgeAvailable = true
    const c = ctx({ kiosk: true })
    mockUseWizardContext.mockReturnValue(c)
    const open = vi.spyOn(window, "open").mockReturnValue(null)
    renderRoute()

    await stepProps!.onCommit("raisenow")
    expect(open).toHaveBeenCalledOnce()
    expect(open.mock.calls[0][0]).toBe(PAYMENT.paylinkUrl)
  })

  it("a badge session without a code sees the payer's address masked (ACC-10)", async () => {
    maskShown = true
    try {
      mockUseWizardContext.mockReturnValue(
        ctx({
          paymentChoice: "rechnung",
          paymentData: { ...PAYMENT, paymentMethod: "rechnung" },
        }),
      )
      await act(async () => {
        renderRoute()
      })
      expect(screen.getByTestId("confirmation-email").textContent).toBe(
        `masked(${PAYMENT.payerEmail})`,
      )
    } finally {
      maskShown = false
    }
  })

  it("hands StepCheckout the same masking for the address before the commit", () => {
    maskShown = true
    try {
      mockUseWizardContext.mockReturnValue(ctx())
      renderRoute()
      expect(stepProps!.shownEmail!("a@b.ch")).toBe("masked(a@b.ch)")
    } finally {
      maskShown = false
    }
  })

  it("once committed, shows the confirmation of the method the server names", async () => {
    mockUseWizardContext.mockReturnValue(
      ctx({
        paymentChoice: "monthly",
        // A retry after a lost answer: the server kept the first method.
        paymentData: { ...PAYMENT, paymentMethod: "rechnung" },
      }),
    )
    await act(async () => {
      renderRoute()
    })
    expect(screen.queryByTestId("step-checkout")).toBeNull()
    expect(screen.getByTestId("confirmation").textContent).toBe("rechnung")
  })

  it("kiosk: an unfolded QR slip holds the countdown, also once folded again", async () => {
    bridgeAvailable = true
    mockUseWizardContext.mockReturnValue(
      ctx({ kiosk: true, paymentChoice: "rechnung", paymentData: { ...PAYMENT, paymentMethod: "rechnung" } }),
    )
    renderRoute()
    expect(finishHeld).toBe(false)
    act(() => screen.getByText("qr-open").click())
    act(() => screen.getByText("qr-close").click())
    expect(finishHeld).toBe(true)
  })

  it("kiosk TWINT: no countdown while the overlay payment runs; it starts once the overlay reports it", () => {
    bridgeAvailable = true
    mockUseWizardContext.mockReturnValue(
      ctx({ kiosk: true, paymentChoice: "raisenow", paymentData: { ...PAYMENT, paymentMethod: "raisenow" } }),
    )
    renderRoute()
    expect(finishHeld).toBe(true)
    act(() => paymentConfirmed!())
    expect(finishHeld).toBe(false)
  })

  it("finish: the kiosk hands over with the strong reset", async () => {
    bridgeAvailable = true
    const c = ctx({ kiosk: true, paymentChoice: "rechnung", paymentData: { ...PAYMENT, paymentMethod: "rechnung" } })
    mockUseWizardContext.mockReturnValue(c)
    renderRoute()
    await act(async () => screen.getByText("finish").click())
    expect(c.startOver).toHaveBeenCalledOnce()
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("finish: signed in on an own device goes to the past visits, no reset", async () => {
    const c = ctx({ paymentChoice: "rechnung", paymentData: { ...PAYMENT, paymentMethod: "rechnung" } })
    mockUseWizardContext.mockReturnValue(c)
    renderRoute()
    expect(finishSignedIn).toBe(true)
    await act(async () => screen.getByText("finish").click())
    expect(mockNavigate).toHaveBeenCalledWith({ to: "/account/bills" })
    expect(c.startOver).not.toHaveBeenCalled()
  })

  it("a bill the server closed at CHF 0 confirms as free, whatever was chosen (BIL-8)", async () => {
    mockUseWizardContext.mockReturnValue(
      ctx({ paymentChoice: "rechnung", paymentData: { ...PAYMENT, amount: "0.00", paymentMethod: null } }),
    )
    await act(async () => {
      renderRoute()
    })
    expect(screen.getByTestId("confirmation").textContent).toBe("free")
  })

  it("a guest's finish bar knows they are not signed in", () => {
    mockUseWizardContext.mockReturnValue(
      ctx({ isAccountLoggedIn: false, paymentChoice: "rechnung", paymentData: { ...PAYMENT, paymentMethod: "rechnung" } }),
    )
    renderRoute()
    expect(finishSignedIn).toBe(false)
  })

  describe("online payment (ADR-0056)", () => {
    it("is offered on a person's own device only", () => {
      webMethods = ["rechnung", "wallee_web"]
      mockUseWizardContext.mockReturnValue(ctx())
      renderRoute()
      expect(stepProps?.paymentMethods).toEqual(["rechnung", "wallee_web"])
      cleanup()

      // Its feature flag is off for this person (ADR-0058).
      mockUseWizardContext.mockReturnValue(ctx({ hasFeature: () => false }))
      renderRoute()
      expect(stepProps?.paymentMethods).toEqual(["rechnung"])
      cleanup()

      // A badge session, which the server refuses.
      mockUseWizardContext.mockReturnValue(ctx({ isTagIdentified: true, ownDevice: false }))
      renderRoute()
      expect(stepProps?.paymentMethods).toEqual(["rechnung"])
      cleanup()

      // Even if a kiosk were configured for it.
      kioskMethods = ["rechnung", "wallee_web"]
      mockUseWizardContext.mockReturnValue(ctx({ kiosk: true }))
      renderRoute()
      expect(stepProps?.paymentMethods).toEqual(["rechnung"])
    })

    it("keeps step 3 on the way out and shows the result on the way back", () => {
      const at = (webPayment: object, webPaymentShown = true) => {
        cleanup()
        mockUseWizardContext.mockReturnValue(
          ctx({ openCheckout: null, openCheckoutLoading: true, webPayment, webPaymentShown }),
        )
        renderRoute()
        return screen.queryByTestId("web-payment-result")?.textContent
      }
      expect(at({ phase: "starting" }, false)).toBeUndefined()
      // Before the visit is loaded, and long after it was closed.
      expect(at({ phase: "checking" })).toBe("checking")
      expect(at({ phase: "paid" })).toBe("paid")
    })
  })

  describe("payment terminal (ADR-0051)", () => {
    it("offers the terminal card only on a kiosk that drives a terminal", () => {
      kioskMethods = ["wallee_terminal", "rechnung"]
      mockUseWizardContext.mockReturnValue(ctx({ kiosk: true }))
      renderRoute()
      expect(stepProps?.paymentMethods).toEqual(["rechnung"])
      cleanup()

      bridgeStub.features = ["nfc", "payment-terminal"]
      ;(bridgeStub as { terminalPay?: unknown }).terminalPay = vi.fn()
      renderRoute()
      // Invoice first, paying now second (#833).
      expect(stepProps?.paymentMethods).toEqual(["rechnung", "wallee_terminal"])
    })

    it("a kiosk that drives a terminal pays there, not by RaiseNow (BIL-51)", () => {
      kioskMethods = ["rechnung", "raisenow", "wallee_terminal"]
      bridgeStub.features = ["nfc", "payment-terminal"]
      ;(bridgeStub as { terminalPay?: unknown }).terminalPay = vi.fn()
      mockUseWizardContext.mockReturnValue(ctx({ kiosk: true }))
      renderRoute()
      expect(stepProps?.paymentMethods).toEqual(["rechnung", "wallee_terminal"])
    })

    it("a member's invoice is the Sammelrechnung only (BIL-51)", () => {
      mockUseWizardContext.mockReturnValue(ctx({ isMember: true }))
      renderRoute()
      expect(stepProps?.paymentMethods).toEqual(["monthly", "raisenow"])
    })

    it("an approved terminal payment confirms from the attempt, with the kiosk countdown", async () => {
      const c = ctx({
        kiosk: true,
        paymentChoice: "wallee_terminal",
        terminal: {
          phase: "approved",
          checkoutId: "co-1",
          amount: 25,
          payerEmail: "max@test.com",
          errorText: null,
        },
      })
      mockUseWizardContext.mockReturnValue(c)
      renderRoute()
      expect(screen.getByTestId("confirmation").textContent).toBe("wallee_terminal")
      expect(finishHeld).toBe(false)
      await act(async () => screen.getByText("finish").click())
      expect(c.startOver).toHaveBeenCalled()
    })
  })
})
