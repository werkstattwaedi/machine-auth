// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * StepCheckin footer — kiosk redesign:
 *   - with onStartVisit (kiosk): "Besuch starten" is the filled primary,
 *     "Material erfassen" the outline secondary; no "Weiter"
 *   - without it (browser): the single "Weiter" stays
 *   - both kiosk actions run the same form validation path
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react"
import { StepCheckin } from "./step-checkin"
import type { CheckoutPerson } from "./use-checkout-state"

afterEach(cleanup)

const tagPerson: CheckoutPerson = {
  id: "p1",
  firstName: "Max",
  lastName: "Muster",
  email: "max@example.com",
  userType: "erwachsen",
  termsAccepted: true,
  isPreFilled: true,
  usageType: "regular",
  userId: null,
}

function renderCheckin(opts: {
  persons?: CheckoutPerson[]
  onStartVisit?: () => Promise<void>
  onAdvance?: () => Promise<void>
  visitStarted?: boolean
}) {
  return render(
    <StepCheckin
      persons={opts.persons ?? [tagPerson]}
      personsDispatch={vi.fn()}
      isAnonymous={false}
      kiosk
      isAccountLoggedIn={false}
      signedInUserId={null}
      isMember={false}
      onAdvance={opts.onAdvance}
      onStartVisit={opts.onStartVisit}
      visitStarted={opts.visitStarted}
    />,
  )
}

describe("StepCheckin kiosk footer", () => {
  it("renders 'Besuch starten' as primary and 'Material erfassen' as secondary", () => {
    renderCheckin({ onStartVisit: vi.fn().mockResolvedValue(undefined) })
    expect(
      screen.getByRole("button", { name: /Besuch starten/ }),
    ).toBeTruthy()
    expect(
      screen.getByRole("button", { name: /Material erfassen/ }),
    ).toBeTruthy()
    expect(screen.queryByRole("button", { name: /^Weiter$/ })).toBeNull()
  })

  it("keeps the single 'Weiter' without onStartVisit (browser flow)", () => {
    renderCheckin({})
    expect(screen.getByRole("button", { name: /Weiter/ })).toBeTruthy()
    expect(
      screen.queryByRole("button", { name: /Besuch starten/ }),
    ).toBeNull()
  })

  it("'Besuch starten' runs onStartVisit for a valid form", async () => {
    const onStartVisit = vi.fn().mockResolvedValue(undefined)
    renderCheckin({ onStartVisit })
    fireEvent.click(screen.getByRole("button", { name: /Besuch starten/ }))
    await waitFor(() => expect(onStartVisit).toHaveBeenCalledOnce())
  })

  it("'Material erfassen' runs onAdvance (the /visit path)", async () => {
    const onAdvance = vi.fn().mockResolvedValue(undefined)
    renderCheckin({
      onStartVisit: vi.fn().mockResolvedValue(undefined),
      onAdvance,
    })
    fireEvent.click(screen.getByRole("button", { name: /Material erfassen/ }))
    await waitFor(() => expect(onAdvance).toHaveBeenCalledOnce())
  })

  // Issue #465: once a checkout is already running the visit is started, so
  // "Besuch starten" must disappear and "Material erfassen" becomes the
  // primary action.
  it("drops 'Besuch starten' and keeps only 'Material erfassen' when a checkout is already open", () => {
    renderCheckin({
      onStartVisit: vi.fn().mockResolvedValue(undefined),
      onAdvance: vi.fn().mockResolvedValue(undefined),
      visitStarted: true,
    })
    expect(
      screen.getByRole("button", { name: /Material erfassen/ }),
    ).toBeTruthy()
    expect(
      screen.queryByRole("button", { name: /Besuch starten/ }),
    ).toBeNull()
    expect(screen.queryByRole("button", { name: /^Weiter$/ })).toBeNull()
  })

  it("shows 'Besuch starten' as primary when no checkout is open yet", () => {
    renderCheckin({
      onStartVisit: vi.fn().mockResolvedValue(undefined),
      onAdvance: vi.fn().mockResolvedValue(undefined),
      visitStarted: false,
    })
    expect(
      screen.getByRole("button", { name: /Besuch starten/ }),
    ).toBeTruthy()
    expect(
      screen.getByRole("button", { name: /Material erfassen/ }),
    ).toBeTruthy()
  })

  it("'Material erfassen' runs onAdvance when a checkout is already open", async () => {
    const onAdvance = vi.fn().mockResolvedValue(undefined)
    renderCheckin({
      onStartVisit: vi.fn().mockResolvedValue(undefined),
      onAdvance,
      visitStarted: true,
    })
    fireEvent.click(screen.getByRole("button", { name: /Material erfassen/ }))
    await waitFor(() => expect(onAdvance).toHaveBeenCalledOnce())
  })

  // KIO-21: with everyone on Begleitung there is no visit to start.
  describe("everyone on Begleitung", () => {
    const accompanying = { ...tagPerson, usageType: "materialbezug" as const }

    it("greys out 'Besuch starten' and makes 'Material erfassen' the primary", () => {
      renderCheckin({
        persons: [accompanying],
        onStartVisit: vi.fn().mockResolvedValue(undefined),
        onAdvance: vi.fn().mockResolvedValue(undefined),
      })
      const start = screen.getByRole("button", { name: /Besuch starten/ })
      expect(start).toHaveProperty("disabled", true)
      expect(start.className).toContain("bg-white")
      const material = screen.getByRole("button", { name: /Material erfassen/ })
      expect(material.className).toContain("bg-cog-teal ")
    })

    it("one person working in the workshop enables it again", () => {
      renderCheckin({
        persons: [accompanying, { ...tagPerson, id: "p2", firstName: "Mia" }],
        onStartVisit: vi.fn().mockResolvedValue(undefined),
      })
      expect(
        screen.getByRole("button", { name: /Besuch starten/ }),
      ).toHaveProperty("disabled", false)
    })
  })
})
