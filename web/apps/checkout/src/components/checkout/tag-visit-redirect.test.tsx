// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * TagVisitRedirect — a person identified on /checkin with an open checkout
 * (CHK-60, KIO-34): one from an earlier day goes on to /checkout, today's
 * stays on /checkin.
 *   - waits for the open-checkout query to resolve before deciding
 *   - decides once per identified user, so a later deliberate way back to
 *     /checkin isn't bounced
 *   - preserves picc/cmac/kiosk on the redirect
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { render, cleanup } from "@testing-library/react"
import { TagVisitRedirect } from "./tag-visit-redirect"

const mockNavigate = vi.fn()
let mockPathname = "/checkin"
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => ({ pathname: mockPathname }),
}))

const mockUseWizardContext = vi.fn()
vi.mock("./wizard-context", () => ({
  useWizardContext: () => mockUseWizardContext(),
}))

afterEach(() => {
  cleanup()
  mockNavigate.mockReset()
  mockUseWizardContext.mockReset()
  mockPathname = "/checkin"
})

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    identifiedUserRef: { id: "user-1" },
    openCheckout: null,
    openCheckoutLoading: false,
    picc: "P1",
    cmac: "C1",
    kiosk: true,
    ...overrides,
  }
}

function todayCheckout(id = "co-1") {
  return { id, created: { toDate: () => new Date() } }
}

function staleCheckout(id = "co-1") {
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
  return { id, created: { toDate: () => twoDaysAgo } }
}

describe("TagVisitRedirect", () => {
  it("keeps a person with an open checkout from today on /checkin", () => {
    mockUseWizardContext.mockReturnValue(ctx({ openCheckout: todayCheckout() }))
    render(<TagVisitRedirect />)
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("forwards to /checkout when the open checkout is stale", () => {
    mockUseWizardContext.mockReturnValue(ctx({ openCheckout: staleCheckout() }))
    render(<TagVisitRedirect />)
    expect(mockNavigate).toHaveBeenCalledWith({
      to: "/checkout",
      search: { picc: "P1", cmac: "C1", kiosk: "" },
      replace: true,
    })
  })

  it("waits while the open-checkout query is still loading", () => {
    mockUseWizardContext.mockReturnValue(
      ctx({ openCheckout: null, openCheckoutLoading: true }),
    )
    const { rerender } = render(<TagVisitRedirect />)
    expect(mockNavigate).not.toHaveBeenCalled()

    // Query resolves WITH a checkout — now it forwards.
    mockUseWizardContext.mockReturnValue(ctx({ openCheckout: staleCheckout() }))
    rerender(<TagVisitRedirect />)
    expect(mockNavigate).toHaveBeenCalledOnce()
  })

  it("lets the person go back to /checkin after the redirect", () => {
    mockUseWizardContext.mockReturnValue(ctx({ openCheckout: staleCheckout() }))
    const { rerender } = render(<TagVisitRedirect />)
    mockPathname = "/checkout"
    rerender(<TagVisitRedirect />)
    mockPathname = "/checkin"
    rerender(<TagVisitRedirect />)
    expect(mockNavigate).toHaveBeenCalledOnce()
  })

  it("redirects again when a different badge identifies a new user", () => {
    mockUseWizardContext.mockReturnValue(ctx({ openCheckout: staleCheckout() }))
    const { rerender } = render(<TagVisitRedirect />)
    expect(mockNavigate).toHaveBeenCalledTimes(1)

    mockUseWizardContext.mockReturnValue(
      ctx({
        identifiedUserRef: { id: "user-2" },
        openCheckout: staleCheckout("co-2"),
      }),
    )
    rerender(<TagVisitRedirect />)
    expect(mockNavigate).toHaveBeenCalledTimes(2)
  })

  it("does nothing for anonymous sessions", () => {
    mockUseWizardContext.mockReturnValue(
      ctx({ identifiedUserRef: null, openCheckout: staleCheckout() }),
    )
    render(<TagVisitRedirect />)
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("does not navigate when already past /checkin", () => {
    mockPathname = "/visit"
    mockUseWizardContext.mockReturnValue(ctx({ openCheckout: staleCheckout() }))
    render(<TagVisitRedirect />)
    expect(mockNavigate).not.toHaveBeenCalled()
  })
})
