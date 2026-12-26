// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Step 4 after Wallee's page: what each answer lets the person do. */

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const navigate = vi.fn()
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }))
vi.mock("@modules/lib/firebase-context", () => ({ useDb: () => ({}), useFunctions: () => ({}) }))
vi.mock("@modules/lib/firestore-helpers", () => ({ checkoutRef: (_db: unknown, id: string) => ({ id }) }))
let checkout: object | null = null
vi.mock("@modules/lib/firestore", () => ({ useDocument: () => ({ data: checkout }) }))
const ctx = {
  isAccountLoggedIn: true,
  webPaymentReady: true,
  hasFeature: vi.fn(() => true),
  checkoutId: "co1" as string | null,
  startWebPayment: vi.fn(async () => {}),
  recheckWebPayment: vi.fn(),
  clearWebPayment: vi.fn(),
}
vi.mock("./wizard-context", () => ({ useWizardContext: () => ctx }))

import { WebPaymentResult } from "./web-payment-result"
import type { WebPaymentPhase } from "./use-web-payment"

const show = (phase: WebPaymentPhase, more: object = {}) =>
  render(
    <WebPaymentResult
      payment={{ phase, checkoutId: "co1", amount: 25, payerEmail: "max@example.com", ...more }}
    />,
  )
const CLOSE_LINE = "Du kannst dieses Fenster jetzt schliessen."
const buttons = () => screen.queryAllByRole<HTMLButtonElement>("button")

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  checkout = null
  ctx.webPaymentReady = true
  ctx.isAccountLoggedIn = true
  ctx.checkoutId = "co1"
})

describe("WebPaymentResult", () => {
  it("checking offers nothing, and copes without an amount", () => {
    show("checking", { amount: null })
    expect(screen.getByRole("status")).toBe(screen.getByTestId("web-payment-checking"))
    expect(buttons()).toHaveLength(0)
    expect(screen.getByTestId("payment-frame").textContent).not.toContain("CHF")
  })

  it("paid shows the confirmation, with the PDF once the bill is known", () => {
    show("paid")
    expect(screen.getByTestId("payment-confirmation").textContent).toContain("max@example.com")
    expect(buttons()).toHaveLength(1)
    cleanup()
    checkout = { billRef: { id: "b1" } }
    show("paid")
    expect(buttons()).toHaveLength(2)
  })

  it("approved: done, but not called paid and without a PDF until the visit closes", () => {
    checkout = { status: "awaiting_payment" }
    show("approved")
    const status = () => screen.getByRole("status").textContent
    const approved = status()
    expect(screen.getByTestId("payment-confirmation").textContent).toContain("max@example.com")
    expect(screen.getByText(CLOSE_LINE)).toBeTruthy()
    expect(buttons()).toHaveLength(1)
    cleanup()
    checkout = { status: "closed", billRef: { id: "b1" } }
    show("approved")
    expect(status()).not.toBe(approved)
    expect(buttons()).toHaveLength(2)
  })

  it("failed: again, or back to the visit", () => {
    show("failed")
    const [again, back] = buttons()
    fireEvent.click(again)
    expect(ctx.startWebPayment).toHaveBeenCalledOnce()
    fireEvent.click(back)
    expect(ctx.clearWebPayment).toHaveBeenCalledOnce()
  })

  it("failed: only back to the visit once the feature flag is off", () => {
    ctx.hasFeature.mockReturnValueOnce(false)
    show("failed")
    expect(buttons()).toHaveLength(1)
    fireEvent.click(buttons()[0])
    expect(ctx.clearWebPayment).toHaveBeenCalledOnce()
    expect(ctx.startWebPayment).not.toHaveBeenCalled()
  })

  it("can't be tried again before the visit is loaded, nor twice", () => {
    ctx.webPaymentReady = false
    show("failed")
    expect(buttons()[0].disabled).toBe(true)
    cleanup()
    ctx.webPaymentReady = true
    show("starting", { retry: true })
    expect(buttons().every((b) => b.disabled)).toBe(true)
  })

  it.each(["pending", "unreachable"] as const)("%s can be asked again, not paid again", (phase) => {
    show(phase)
    fireEvent.click(buttons()[0])
    expect(ctx.recheckWebPayment).toHaveBeenCalledOnce()
    expect(ctx.startWebPayment).not.toHaveBeenCalled()
    expect(screen.queryByTestId("payment-confirmation")).toBeNull()
  })

  it("unreachable leads back to the visit, and doesn't say goodbye", () => {
    ctx.isAccountLoggedIn = false
    show("unreachable")
    const [, back] = buttons()
    fireEvent.click(back)
    expect(ctx.clearWebPayment).toHaveBeenCalledOnce()
    expect(navigate).not.toHaveBeenCalled()
  })

  it.each([
    ["without an open visit", null],
    ["with another visit open", "co2"],
  ])("unreachable %s has nothing to go back to", (_name, checkoutId) => {
    ctx.checkoutId = checkoutId
    show("unreachable")
    fireEvent.click(buttons()[1])
    expect(ctx.clearWebPayment).not.toHaveBeenCalled()
    expect(screen.queryByText(CLOSE_LINE)).toBeNull()
  })

  it("only an outcome that needs nothing more says the window can be closed", () => {
    show("pending")
    expect(screen.getByText(CLOSE_LINE)).toBeTruthy()
    cleanup()
    ctx.isAccountLoggedIn = false
    ctx.checkoutId = null
    show("unreachable")
    expect(screen.queryByText(CLOSE_LINE)).toBeNull()
    expect(buttons()).toHaveLength(1)
  })

  it("elsewhere shows nothing of the payment", () => {
    const { container } = show("elsewhere")
    expect(screen.getByTestId("payment-elsewhere")).toBeTruthy()
    expect(container.textContent).not.toContain("25")
    expect(container.textContent).not.toContain("max@example.com")
  })
})
