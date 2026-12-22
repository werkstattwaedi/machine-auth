// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * BridgeNfcRouter — kiosk tap routing + session protection:
 *   - pristine anonymous session: tap navigates straight to /checkin
 *   - identified session with nothing to keep (wizard guard or a signed-in
 *     principal outside the wizard): a registered badge wipes + reloads
 *     without a dialog, never switches principal in place (#689)
 *   - member area (/account/*): taps are ignored
 *   - preservable session (open checkout / dirty form): tap probes the tag
 *     (no SDM counter consumed) and opens the right dialog instead of
 *     navigating — switch/discard for a registered badge, the purchase
 *     offer for an unregistered one (identified session), the sign-in-first
 *     notice for an unregistered one (anonymous session)
 *   - Abbrechen keeps the current session, no navigation
 *   - confirmTagSwitch wipes the bridge partition and hard-reloads into
 *     /checkin carrying the NEW tag's params
 *   - unreadable taps (no url / missing params) toast
 *   - anonymous (un-identified) preservable session: title frames the
 *     discard, the confirm is the red destructive "Verwerfen" variant (#468)
 *   - identified preservable session: title frames the badge switch, the
 *     confirm keeps the benign default "Benutzer wechseln" variant, and the body
 *     names whose visit is parked when the holder name is known (#468)
 *   - issue #732: tap during the "Besuch starten" countdown starts that visit,
 *     then switches with the start-screen toast param and no dialog; a tap on
 *     an unstarted check-in without a countdown asks (notStarted copy) even
 *     with nothing to keep; a failed start falls back to that dialog
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useEffect } from "react"
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react"
import type { NfcTagEvent } from "@modules/lib/use-bridge"

const mockNavigate = vi.fn()
const mockLocation: { pathname: string; search?: { started?: string } } = {
  pathname: "/checkin",
}
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => mockNavigate,
  useLocation: () => mockLocation,
}))

const mockToastError = vi.fn()
const mockToastInfo = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    info: (...args: unknown[]) => mockToastInfo(...args),
  },
}))

let tagCallback: ((event: NfcTagEvent) => void) | null = null
const mockResetSession = vi.fn().mockResolvedValue(undefined)
vi.mock("@modules/lib/use-bridge", () => ({
  useBridge: () => ({
    available: true,
    features: ["nfc"],
    onNfcTag: (cb: (event: NfcTagEvent) => void) => {
      tagCallback = cb
      return () => {
        tagCallback = null
      }
    },
    resetSession: mockResetSession,
  }),
  resolveBridgeBearer: vi.fn().mockResolvedValue("kiosk-bearer"),
}))

// The live Auth principal, read at tap time; anonymous/absent by default.
const mockAuth: { currentUser: { isAnonymous: boolean } | null } = {
  currentUser: null,
}
vi.mock("@modules/lib/firebase-context", () => ({
  useFunctions: () => ({}),
  useFirebaseAuth: () => mockAuth,
}))

let holderTokenId: string | null = null
vi.mock("@modules/lib/token-auth", () => ({
  getKioskTokenUser: () => (holderTokenId ? { tokenId: holderTokenId } : null),
}))

// probeTag callable — registered by default; individual tests flip it.
const mockProbeTag = vi.fn()
vi.mock("@modules/lib/rpc", () => ({
  rpcCallable: () => mockProbeTag,
}))

// The purchase dialog pulls in the full Firebase/mutation stack (covered by
// its own tests); stub it with a marker that records the offer and mirrors
// the real dialog's voucher-keyed dry-run quote effect, so tests can assert
// that a same-badge re-tap does not re-fire the quote (issue #515).
const { quoteEffectVouchers } = vi.hoisted(() => ({
  quoteEffectVouchers: [] as string[],
}))
vi.mock("./checkout/badge-purchase-dialog", async () => {
  const { useEffect } = await import("react")
  return {
    BadgePurchaseDialog: ({
      offer,
    }: {
      offer: { tokenId: string; badgeVoucher: string } | null
    }) => {
      const voucher = offer?.badgeVoucher ?? null
      useEffect(() => {
        if (voucher) quoteEffectVouchers.push(voucher)
      }, [voucher])
      return offer ? (
        <div data-testid="badge-purchase-stub">
          {offer.tokenId}:{offer.badgeVoucher}
        </div>
      ) : null
    },
  }
})

import { BridgeNfcRouter, confirmTagSwitch } from "./bridge-nfc-router"
import { useIdleDialog } from "./checkout/kiosk-idle-dialog"
import {
  announceReset,
  forgetPageReplacementForTest,
  WIPE_STEP_TIMEOUT_MS,
} from "./checkout/page-replacement"

const PRISTINE = {
  preservable: false,
  identified: false,
  committed: false,
  holderName: null as string | null,
  badgeTokenIds: [] as string[],
  paymentInProgress: false,
  autoStartPending: false,
  onCheckinScreen: false,
  onGreeting: false,
  holderFirstName: null as string | null,
}
const mockSessionState = vi.fn().mockReturnValue(PRISTINE)
const mockStartPendingVisit = vi.fn()
const mockSaveEdits = vi.fn(async () => true)
vi.mock("./checkout/kiosk-session-guard", () => ({
  UNSAVED_NOTE: "UNSAVED",
  getKioskSessionState: () => mockSessionState(),
  saveEditsBeforeWipe: () => mockSaveEdits(),
  startPendingVisit: () => mockStartPendingVisit(),
}))

beforeEach(() => {
  mockProbeTag.mockResolvedValue({
    data: { tokenId: "t1", registered: true },
  })
})

afterEach(() => {
  cleanup()
  mockNavigate.mockReset()
  mockToastError.mockReset()
  mockToastInfo.mockReset()
  mockResetSession.mockClear()
  mockSessionState.mockReset()
  mockSessionState.mockReturnValue(PRISTINE)
  mockProbeTag.mockReset()
  mockStartPendingVisit.mockReset()
  quoteEffectVouchers.length = 0
  tagCallback = null
  mockAuth.currentUser = null
  holderTokenId = null
  forgetPageReplacementForTest()
  mockLocation.pathname = "/checkin"
  mockLocation.search = undefined
})

const TAG_URL = "https://id.example.ch/?picc=PICC1&cmac=CMAC1"

/** Until a tap's lookup, and all that follows from it, is through: every step
 * is a promise, so none of them outlasts a turn of the event loop. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve)))

function tap(url?: string) {
  act(() => {
    tagCallback?.({ physicalUid: "uid1", ...(url ? { url } : {}) })
  })
}

describe("BridgeNfcRouter", () => {
  it("navigates straight to /checkin when the session is pristine", () => {
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(mockNavigate).toHaveBeenCalledOnce()
    const { to, search, replace } = mockNavigate.mock.calls[0][0]
    expect({ to, replace }).toEqual({ to: "/checkin", replace: true })
    // Whose visit was started is still to be told, if it is still there.
    expect(search({ kiosk: "", tried: "A", started: "Bo" })).toEqual({
      picc: "PICC1",
      cmac: "CMAC1",
      kiosk: "",
      started: "Bo",
    })
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("navigates in place over a pristine anonymous Auth session", () => {
    mockAuth.currentUser = { isAnonymous: true }
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(mockNavigate).toHaveBeenCalledOnce()
    expect(mockProbeTag).not.toHaveBeenCalled()
  })

  // Issue #689: an idle identified screen was switched in place, leaving the
  // wizard's listeners bound to the previous member.
  it("identified session with nothing to keep: wipe + reload, no dialog", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      holderName: "Max Muster",
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(mockResetSession).toHaveBeenCalledWith({ keepWindowOpen: true }),
    )
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  // Issues #769/#752: on the confirmation page the checkout is closed — the
  // guard reports `committed` and nothing preservable, whatever persons the
  // wizard still holds.
  it("identified session after the commit: wipe + reload, no dialog", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      committed: true,
      holderName: "Max Muster",
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(mockResetSession).toHaveBeenCalledWith({ keepWindowOpen: true }),
    )
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("guest after the commit: wipe + reload, no discard dialog", async () => {
    mockAuth.currentUser = { isAnonymous: true }
    mockSessionState.mockReturnValue({ ...PRISTINE, committed: true })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(mockResetSession).toHaveBeenCalledWith({ keepWindowOpen: true }),
    )
    // Not in place: the wizard still holds the guest's persons.
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("signed-in principal outside the wizard: wipe + reload, no dialog", async () => {
    // No wizard mounted (e.g. /login) — the guard reports pristine.
    mockLocation.pathname = "/login"
    mockAuth.currentUser = { isAnonymous: false }
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(mockResetSession).toHaveBeenCalledWith({ keepWindowOpen: true }),
    )
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("unregistered badge over an identified session with nothing to keep: purchase offer", async () => {
    mockSessionState.mockReturnValue({ ...PRISTINE, identified: true })
    mockProbeTag.mockResolvedValue({
      data: { tokenId: "t9", registered: false, badgeVoucher: "v1" },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(screen.getByTestId("badge-purchase-stub")).toBeTruthy()
    expect(mockResetSession).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  // probeTag answers registered:false without a voucher for a badge that
  // can't be sold (e.g. deactivated) — nothing to offer, and the principal
  // must still not switch in place.
  it("unregistered badge without a voucher over an identified session: wipe + reload", async () => {
    mockSessionState.mockReturnValue({ ...PRISTINE, identified: true })
    mockProbeTag.mockResolvedValue({
      data: { tokenId: "t9", registered: false },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(mockResetSession).toHaveBeenCalledWith({ keepWindowOpen: true }),
    )
    expect(screen.queryByTestId("badge-purchase-stub")).toBeNull()
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  // The router can't tell the holder's own badge from another one before
  // the (counter-consuming) verify, so a member re-tapping their own badge
  // gets the same clean reload — harmless, the reload re-identifies them.
  it("member re-tapping their own badge with nothing started: reload, no dialog", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      holderName: "Max Muster",
    })
    mockProbeTag.mockResolvedValue({
      data: { tokenId: "own-badge", registered: true },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() => expect(mockResetSession).toHaveBeenCalledOnce())
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("ignores taps in the member area", async () => {
    mockLocation.pathname = "/account/profile"
    mockAuth.currentUser = { isAnonymous: false }
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    tap() // not even an unreadable-tag toast
    await settle()
    expect(mockProbeTag).not.toHaveBeenCalled()
    expect(mockResetSession).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(mockToastError).not.toHaveBeenCalled()
    expect(screen.queryByTestId("badge-purchase-stub")).toBeNull()
  })

  it("ignores a tap while a terminal payment runs (ADR-0051)", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      preservable: true,
      identified: true,
      paymentInProgress: true,
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(mockToastInfo).toHaveBeenCalledWith(
      "Bitte schliesse zuerst die Zahlung am Terminal ab.",
    )
    expect(mockProbeTag).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(mockResetSession).not.toHaveBeenCalled()
  })

  it("asks for confirmation instead of navigating when a session is active", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: false,
      holderName: null,
      badgeTokenIds: [],
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(
      await screen.findByText("Laufenden Checkout verwerfen?"),
    ).toBeTruthy()
    expect(mockNavigate).not.toHaveBeenCalled()
    // The pre-check must be the counter-preserving probe, not a full verify.
    expect(mockProbeTag).toHaveBeenCalledWith({
      picc: "PICC1",
      cmac: "CMAC1",
      bearer: "kiosk-bearer",
    })
  })

  it("anonymous session: discard title + red destructive Verwerfen confirm", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: false,
      holderName: null,
      badgeTokenIds: [],
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(
      await screen.findByText("Laufenden Checkout verwerfen?"),
    ).toBeTruthy()
    // Honest discard copy, not the reassuring handoff.
    expect(screen.getByText(/wird verworfen/)).toBeTruthy()
    expect(screen.queryByText(/zwischengespeichert/)).toBeNull()
    // The confirm carries the destructive fill (matches Neuer Checkout). The
    // base class always references `destructive` for focus/aria rings, so
    // assert on the variant-specific `bg-destructive` fill.
    const confirm = screen.getByRole("button", { name: "Verwerfen" })
    expect(confirm.className).toContain("bg-destructive")
  })

  it("identified session: switch title + default Benutzer wechseln confirm + names the parked visit", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: true,
      holderName: "Michael Schneider",
      badgeTokenIds: [],
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(await screen.findByText("Benutzer wechseln?")).toBeTruthy()
    // Reassuring handoff copy naming the current visitor, no discard warning.
    expect(
      screen.getByText(/Der Besuch von Michael Schneider ist zwischengespeichert/),
    ).toBeTruthy()
    expect(screen.queryByText(/wird verworfen/)).toBeNull()
    const confirm = screen.getByRole("button", { name: "Benutzer wechseln" })
    expect(confirm.className).not.toContain("bg-destructive")
    expect(confirm.className).toContain("bg-primary")
  })

  it("identified session with no holder name: falls back to the name-less handoff copy", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: true,
      holderName: null,
      badgeTokenIds: [],
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(
      await screen.findByText(/Der offene Besuch ist zwischengespeichert/),
    ).toBeTruthy()
    expect(screen.queryByText(/Der Besuch von/)).toBeNull()
  })

  it("Abbrechen dismisses the dialog and keeps the session", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: false,
      holderName: null,
      badgeTokenIds: [],
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await screen.findByText("Laufenden Checkout verwerfen?")
    fireEvent.click(screen.getByRole("button", { name: "Abbrechen" }))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(mockResetSession).not.toHaveBeenCalled()
  })

  it("unregistered badge mid-identified-session: purchase offer, session untouched", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: true,
      holderName: "Michael Schneider",
      badgeTokenIds: [],
    })
    mockProbeTag.mockResolvedValue({
      data: {
        tokenId: "04aabbccddeeff",
        registered: false,
        badgeVoucher: "voucher-1",
      },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(screen.getByTestId("badge-purchase-stub")).toBeTruthy()
    // No switch dialog, no navigation — the running session is untouched.
    expect(screen.queryByText("Benutzer wechseln?")).toBeNull()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(mockResetSession).not.toHaveBeenCalled()
  })

  it("same-badge re-tap while the purchase offer is open is a no-op (no quote re-fetch)", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: true,
      holderName: "Michael Schneider",
      badgeTokenIds: [],
    })
    mockProbeTag.mockResolvedValueOnce({
      data: { tokenId: "04aa", registered: false, badgeVoucher: "voucher-1" },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(screen.getByTestId("badge-purchase-stub")).toBeTruthy()
    expect(quoteEffectVouchers).toEqual(["voucher-1"])

    // The second physical tap of the SAME badge advances the SDM counter, so
    // the probe mints a FRESH voucher — the guard must still treat it as the
    // same offer.
    mockProbeTag.mockResolvedValueOnce({
      data: { tokenId: "04aa", registered: false, badgeVoucher: "voucher-2" },
    })
    tap(TAG_URL)
    await settle()
    expect(mockProbeTag).toHaveBeenCalledTimes(2)
    // Offer identity preserved: the dialog still holds the first voucher and
    // its voucher-keyed quote effect fired exactly once (no spinner reset).
    expect(screen.getByTestId("badge-purchase-stub").textContent).toBe(
      "04aa:voucher-1",
    )
    expect(quoteEffectVouchers).toEqual(["voucher-1"])
  })

  it("different unregistered badge while the offer is open replaces it (newest badge wins)", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: true,
      holderName: "Michael Schneider",
      badgeTokenIds: [],
    })
    mockProbeTag.mockResolvedValueOnce({
      data: { tokenId: "04aa", registered: false, badgeVoucher: "voucher-1" },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(screen.getByTestId("badge-purchase-stub")).toBeTruthy()

    mockProbeTag.mockResolvedValueOnce({
      data: { tokenId: "04bb", registered: false, badgeVoucher: "voucher-2" },
    })
    tap(TAG_URL)
    await settle()
    // The offer switched to the new badge and a new quote was fetched for it.
    expect(screen.getByTestId("badge-purchase-stub").textContent).toBe(
      "04bb:voucher-2",
    )
    expect(quoteEffectVouchers).toEqual(["voucher-1", "voucher-2"])
  })

  it("re-tap of a badge already in the checkout: toast instead of the purchase offer", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: true,
      holderName: "Michael Schneider",
      // The badge line item is already in the open checkout — a confirmed
      // purchase parked its tokenId in the session state.
      badgeTokenIds: ["04aa"],
    })
    mockProbeTag.mockResolvedValueOnce({
      data: { tokenId: "04aa", registered: false, badgeVoucher: "voucher-2" },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(mockToastInfo).toHaveBeenCalledWith(
        "Dieser Badge ist bereits im Checkout.",
      ),
    )
    // No dialog of any kind and no navigation — the session stays put.
    expect(screen.queryByTestId("badge-purchase-stub")).toBeNull()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(quoteEffectVouchers).toEqual([])
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("unregistered badge mid-anonymous-session: sign-in-first notice, no discard dialog", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: false,
      holderName: null,
      badgeTokenIds: [],
    })
    mockProbeTag.mockResolvedValue({
      data: {
        tokenId: "04aabbccddeeff",
        registered: false,
        badgeVoucher: "voucher-1",
      },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(
      await screen.findByTestId("badge-signin-first-dialog"),
    ).toBeTruthy()
    expect(screen.queryByText("Laufenden Checkout verwerfen?")).toBeNull()
    expect(screen.queryByTestId("badge-purchase-stub")).toBeNull()
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("toasts when the mid-session probe fails", async () => {
    mockSessionState.mockReturnValue({
      preservable: true,
      identified: true,
      holderName: null,
      badgeTokenIds: [],
    })
    mockProbeTag.mockRejectedValue(new Error("network"))
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() => expect(mockToastError).toHaveBeenCalledOnce())
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("toasts when the tap carries no url", () => {
    render(<BridgeNfcRouter />)
    tap(undefined)
    expect(mockToastError).toHaveBeenCalledOnce()
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it("toasts when the url lacks the SDM params", () => {
    render(<BridgeNfcRouter />)
    tap("https://id.example.ch/?foo=bar")
    expect(mockToastError).toHaveBeenCalledOnce()
    expect(mockNavigate).not.toHaveBeenCalled()
  })
})

describe("BridgeNfcRouter — kiosk check-in switch rules (issue #732)", () => {
  const replace = vi.fn()
  beforeEach(() => {
    vi.stubGlobal("location", { ...window.location, replace })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    replace.mockReset()
  })

  it("tap during the countdown: starts the visit, then switches with the toast param, no dialog", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      holderName: "Andrea Muster",
      holderFirstName: "Andrea",
      autoStartPending: true,
    })
    mockStartPendingVisit.mockResolvedValue("Andrea")
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(replace).toHaveBeenCalledWith(
        "/checkin?kiosk=&picc=PICC1&cmac=CMAC1&started=Andrea",
      ),
    )
    expect(mockStartPendingVisit).toHaveBeenCalledOnce()
    // The start comes first, then the wipe.
    expect(mockStartPendingVisit.mock.invocationCallOrder[0]).toBeLessThan(
      mockResetSession.mock.invocationCallOrder[0],
    )
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it("tap on an untouched-but-timerless check-in: asks with the notStarted copy", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      holderName: "Andrea Muster",
      holderFirstName: "Andrea",
      onCheckinScreen: true,
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(await screen.findByText("Benutzer wechseln?")).toBeTruthy()
    expect(
      screen.getByText(/Andrea hat noch keinen Besuch gestartet/),
    ).toBeTruthy()
    expect(screen.queryByText(/zwischengespeichert/)).toBeNull()
    expect(mockResetSession).not.toHaveBeenCalled()
    expect(mockStartPendingVisit).not.toHaveBeenCalled()
  })

  it("notStarted copy also applies with family added (preservable)", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      preservable: true,
      identified: true,
      holderName: "Andrea Muster",
      holderFirstName: "Andrea",
      onCheckinScreen: true,
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(
      await screen.findByText(/Andrea hat noch keinen Besuch gestartet/),
    ).toBeTruthy()
  })

  it("a failed start falls back to the switch dialog", async () => {
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      holderName: "Andrea Muster",
      holderFirstName: "Andrea",
      autoStartPending: true,
    })
    mockStartPendingVisit.mockRejectedValue(new Error("write failed"))
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(
      await screen.findByText(/Andrea hat noch keinen Besuch gestartet/),
    ).toBeTruthy()
    expect(mockResetSession).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
  })
})

/** A promise answered by hand. */
function deferred() {
  let resolve!: (value: unknown) => void
  let reject!: (error: Error) => void
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("a tap whose lookup is answered later than something else happens", () => {
  const replace = vi.fn()
  const greeted = {
    ...PRISTINE,
    identified: true,
    holderFirstName: "Andrea",
    onGreeting: true,
  }
  beforeEach(() => {
    vi.stubGlobal("location", { ...window.location, replace })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    replace.mockReset()
  })

  it("asks when the countdown was left for the check-in meanwhile", async () => {
    mockSessionState
      .mockReturnValueOnce({ ...greeted, autoStartPending: true })
      .mockReturnValue({ ...greeted, onGreeting: false, onCheckinScreen: true })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(await screen.findByRole("alertdialog")).toBeTruthy()
    expect(mockStartPendingVisit).not.toHaveBeenCalled()
  })

  it.each([
    ["counting down", { autoStartPending: true }],
    ["stopped, or a first badge", { onCheckinScreen: true }],
  ])("ignores the greeted badge itself: %s", async (_name, over) => {
    holderTokenId = "t1"
    mockSessionState.mockReturnValue({ ...greeted, ...over })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(mockProbeTag).toHaveBeenCalledOnce()
    expect(mockStartPendingVisit).not.toHaveBeenCalled()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(replace).not.toHaveBeenCalled()
  })

  it("ignores the holder's own badge on their running visit too", async () => {
    holderTokenId = "t1"
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      preservable: true,
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(replace).not.toHaveBeenCalled()
  })

  it("passes on whose visit was started when the page couldn't tell it yet", async () => {
    mockLocation.search = { started: "Andrea" }
    mockSessionState.mockReturnValue({ ...PRISTINE, identified: true })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    await vi.waitFor(() =>
      expect(replace).toHaveBeenCalledExactlyOnceWith(
        "/checkin?kiosk=&picc=PICC1&cmac=CMAC1&started=Andrea",
      ),
    )
  })

  it("on a finished checkout their own badge starts over", async () => {
    holderTokenId = "t1"
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      identified: true,
      committed: true,
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce())
  })

  it("a newer tap closes what an older one had opened", async () => {
    mockSessionState.mockReturnValue({ ...PRISTINE, preservable: true })
    mockProbeTag.mockResolvedValueOnce({
      data: { tokenId: "t9", registered: false, badgeVoucher: "v" },
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    expect(await screen.findByTestId("badge-signin-first-dialog")).toBeTruthy()
    tap(TAG_URL)
    await settle()
    expect(screen.queryByTestId("badge-signin-first-dialog")).toBeNull()
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1)
  })

  // The wipe has signed the last person out already: the page looks unused.
  it("during a reset: a page of its own, which tells whose visit started", async () => {
    holderTokenId = "t0"
    announceReset({ startedHint: "Andrea" })
    holderTokenId = null
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await vi.waitFor(() =>
      expect(replace).toHaveBeenCalledExactlyOnceWith(
        "/checkin?kiosk=&picc=PICC1&cmac=CMAC1&started=Andrea",
      ),
    )
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  // Their visit was cancelled, or somebody chose "Neuer Checkout".
  it.each([[{}], [{ cancelledHint: true }]])(
    "during any other reset their own badge is a new tap: %o",
    async (hints) => {
      holderTokenId = "t1"
      announceReset(hints)
      holderTokenId = null
      render(<BridgeNfcRouter />)
      tap(TAG_URL)
      await vi.waitFor(() =>
        expect(replace).toHaveBeenCalledExactlyOnceWith(
          "/checkin?kiosk=&picc=PICC1&cmac=CMAC1",
        ),
      )
    },
  )

  describe("two badges in a row", () => {
    /** Taps P1, then P2; both lookups are answered by hand. */
    const twoTaps = () => {
      const lookups: Record<string, ReturnType<typeof deferred>> = {
        P1: deferred(),
        P2: deferred(),
      }
      mockProbeTag.mockImplementation(
        ({ picc }: { picc: string }) => lookups[picc].promise,
      )
      render(<BridgeNfcRouter />)
      for (const picc of ["P1", "P2"]) {
        tap(`https://id.example.ch/?picc=${picc}&cmac=C`)
      }
      return lookups
    }
    const known = (tokenId: string) => ({ data: { tokenId, registered: true } })

    it("the later tap wins, though answered first", async () => {
      mockSessionState.mockReturnValue({ ...PRISTINE, identified: true })
      const { P1, P2 } = twoTaps()
      P2.resolve(known("t2"))
      await settle()
      P1.resolve(known("t1"))
      await vi.waitFor(() =>
        expect(replace).toHaveBeenCalledExactlyOnceWith(
          "/checkin?kiosk=&picc=P2&cmac=C",
        ),
      )
    })

    it("the later tap wins while the first one's hand-off still runs", async () => {
      mockSessionState.mockReturnValue({ ...greeted, autoStartPending: true })
      const started = deferred()
      mockStartPendingVisit.mockReturnValue(started.promise)
      const { P1, P2 } = twoTaps()
      P1.resolve(known("t1"))
      await settle()
      P2.resolve(known("t2"))
      await settle()
      started.resolve("Andrea")
      await vi.waitFor(() =>
        expect(replace).toHaveBeenCalledExactlyOnceWith(
          "/checkin?kiosk=&picc=P2&cmac=C&started=Andrea",
        ),
      )
    })

    it.each([
      ["runs", true],
      ["is over, the wipe under way", false],
    ])("a badge of nobody tapped while the hand-off %s: next page, no offer here", async (_name, early) => {
      mockSessionState.mockReturnValue({ ...greeted, autoStartPending: true })
      const started = deferred()
      mockStartPendingVisit.mockReturnValue(started.promise)
      const wiped = deferred()
      mockResetSession.mockReturnValueOnce(wiped.promise as Promise<undefined>)
      const { P1, P2 } = twoTaps()
      const nobodys = () =>
        P2.resolve({
          data: { tokenId: "t9", registered: false, badgeVoucher: "v" },
        })
      P1.resolve(known("t1"))
      await settle()
      if (early) nobodys()
      await settle()
      started.resolve("Andrea")
      await settle()
      if (!early) nobodys()
      await settle()
      wiped.resolve(undefined)
      await settle()
      expect(screen.queryByTestId("badge-purchase-stub")).toBeNull()
      await vi.waitFor(() =>
        expect(replace).toHaveBeenCalledExactlyOnceWith(
          "/checkin?kiosk=&picc=P2&cmac=C&started=Andrea",
        ),
      )
    })

    it("a badge of nobody is offered after all when the start fails", async () => {
      mockSessionState.mockReturnValue({ ...greeted, autoStartPending: true })
      const started = deferred()
      mockStartPendingVisit.mockReturnValue(started.promise)
      const { P1, P2 } = twoTaps()
      P1.resolve(known("t1"))
      await settle()
      P2.resolve({
        data: { tokenId: "t9", registered: false, badgeVoucher: "v" },
      })
      await settle()
      started.reject(new Error("offline"))
      await settle()
      expect(screen.getByTestId("badge-purchase-stub")).toBeTruthy()
      expect(replace).not.toHaveBeenCalled()
    })

    it("one still being looked up when the page is about to go is waited for", async () => {
      mockSessionState.mockReturnValue({ ...PRISTINE, identified: true })
      const lookup = deferred()
      const wipe = deferred()
      mockResetSession.mockReturnValueOnce(wipe.promise)
      mockProbeTag.mockImplementation(({ picc }: { picc: string }) =>
        picc === "P2" ? lookup.promise : Promise.resolve(known("t1")),
      )
      render(<BridgeNfcRouter />)
      tap("https://id.example.ch/?picc=P1&cmac=C")
      await vi.waitFor(() => expect(mockResetSession).toHaveBeenCalled())
      tap("https://id.example.ch/?picc=P2&cmac=C")
      wipe.resolve(undefined)
      await settle()
      await settle()
      expect(replace).not.toHaveBeenCalled()
      lookup.resolve(known("t2"))
      await vi.waitFor(() =>
        expect(replace).toHaveBeenCalledExactlyOnceWith(
          "/checkin?kiosk=&picc=P2&cmac=C",
        ),
      )
    })

    it("a later tap that can't be read leaves the first one to it", async () => {
      mockSessionState.mockReturnValue({ ...PRISTINE, identified: true })
      const { P1, P2 } = twoTaps()
      P2.reject(new Error("unreadable"))
      await settle()
      P1.resolve(known("t1"))
      await vi.waitFor(() =>
        expect(replace).toHaveBeenCalledExactlyOnceWith(
          "/checkin?kiosk=&picc=P1&cmac=C",
        ),
      )
    })
  })

  it.each([
    [{ triedHint: "Andrea" }],
    [{ startedHint: "Andrea" }],
  ])("during the reset after their own %o: nothing", async (hints) => {
    holderTokenId = "t1"
    announceReset(hints)
    holderTokenId = null
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    expect(replace).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
  })
})

describe("edits of the running visit that aren't stored yet (#872)", () => {
  it.each([true, false])("are saved before the dialog (all: %s)", async (saved) => {
    mockSaveEdits.mockResolvedValueOnce(saved)
    mockSessionState.mockReturnValue({
      ...PRISTINE,
      preservable: true,
      identified: true,
      unsaved: true,
    })
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    const told = screen.getByRole("alertdialog").textContent!.includes("UNSAVED")
    expect(told).toBe(!saved)
  })

  it("are saved before the wipe", async () => {
    const order: string[] = []
    mockSaveEdits.mockImplementationOnce(async () => {
      order.push("save")
      return true
    })
    await confirmTagSwitch({
      tag: { picc: "P", cmac: "C" },
      resetSession: async () => void order.push("wipe"),
      reload: vi.fn(),
    })
    expect(order).toEqual(["save", "wipe"])
  })
})

it("a question over «Bist du noch da?» isn't reset away, but not left standing either", async () => {
  const reset = vi.fn()
  const IDLE_MS = 300
  function Idle() {
    const [open, setOpen] = useIdleDialog(true, IDLE_MS)
    useEffect(() => {
      if (!open) return
      const timer = setTimeout(reset, IDLE_MS)
      return () => clearTimeout(timer)
    }, [open])
    return open ? <p>idle</p> : <button onClick={() => setOpen(true)}>idle now</button>
  }
  mockSessionState.mockReturnValue({ ...PRISTINE, preservable: true, identified: true })
  render(
    <>
      <Idle />
      <BridgeNfcRouter />
    </>,
  )
  act(() => screen.getByText("idle now").click())
  tap(TAG_URL)
  await settle()
  expect(screen.getByRole("alertdialog")).toBeTruthy()
  expect(screen.queryByText("idle")).toBeNull()
  expect(reset).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(reset).toHaveBeenCalledOnce(), 2_000)
})

describe("the switch dialog once it is confirmed", () => {
  it.each([true, false])("takes no more clicks; a guest's edits aren't stored (%s)", async (identified) => {
    mockSessionState.mockReturnValue({ ...PRISTINE, preservable: true, identified })
    mockResetSession.mockReturnValueOnce(new Promise(() => {}))
    render(<BridgeNfcRouter />)
    tap(TAG_URL)
    await settle()
    mockSaveEdits.mockClear()
    const [cancel, confirm] = screen.getAllByRole("button")
    act(() => confirm.click())
    expect([cancel, confirm]).toSatisfy((all: HTMLButtonElement[]) =>
      all.every((b) => b.disabled),
    )
    expect(mockSaveEdits).toHaveBeenCalledTimes(identified ? 1 : 0)
  })
})

describe("confirmTagSwitch", () => {
  it("goes on when the wipe hangs", async () => {
    vi.useFakeTimers()
    vi.spyOn(console, "error").mockImplementation(() => {})
    const reload = vi.fn()
    void confirmTagSwitch({
      tag: { picc: "P", cmac: "C" },
      resetSession: () => new Promise(() => {}),
      reload,
    })
    await vi.advanceTimersByTimeAsync(WIPE_STEP_TIMEOUT_MS)
    vi.useRealTimers()
    expect(reload).toHaveBeenCalledOnce()
  })

  it("leaves the page to a newer badge", async () => {
    const reload = vi.fn()
    const resetSession = vi.fn().mockResolvedValue(undefined)
    await Promise.all(
      ["P2", "P3"].map((picc) =>
        confirmTagSwitch({ tag: { picc, cmac: "C" }, resetSession, reload }),
      ),
    )
    expect(reload).toHaveBeenCalledExactlyOnceWith(
      "/checkin?kiosk=&picc=P3&cmac=C",
    )
  })

  it("marks a badge's digits as text", async () => {
    const reload = vi.fn()
    await confirmTagSwitch({
      tag: { picc: "a1", cmac: "12345678901234e5" },
      resetSession: vi.fn().mockResolvedValue(undefined),
      reload,
    })
    expect(reload.mock.lastCall![0]).toContain("cmac=%2212345678901234e5%22")
  })

  it("carries the started hint into the reload target", async () => {
    const reload = vi.fn()
    await confirmTagSwitch({
      tag: { picc: "P2", cmac: "C2" },
      resetSession: vi.fn().mockResolvedValue(undefined),
      reload,
      startedHint: "Zoë",
    })
    expect(reload).toHaveBeenCalledWith(
      "/checkin?kiosk=&picc=P2&cmac=C2&started=Zo%C3%AB",
    )
  })

  it("wipes the bridge session then reloads into /checkin with the new params", async () => {
    const resetSession = vi.fn().mockResolvedValue(undefined)
    const reload = vi.fn()
    await confirmTagSwitch({
      tag: { picc: "P2", cmac: "C2" },
      resetSession,
      reload,
    })
    expect(resetSession).toHaveBeenCalledOnce()
    // The takeover reset must opt out of the kiosk's autohide-to-tray — the
    // next user is standing at the kiosk (#516). Regressing to a bare
    // resetSession() would hide the window mid-handoff again.
    expect(resetSession).toHaveBeenCalledWith({ keepWindowOpen: true })
    expect(reload).toHaveBeenCalledWith("/checkin?kiosk=&picc=P2&cmac=C2")
  })

  it("still reloads when the bridge wipe fails", async () => {
    const resetSession = vi.fn().mockRejectedValue(new Error("ipc down"))
    const reload = vi.fn()
    await confirmTagSwitch({
      tag: { picc: "P2", cmac: "C2" },
      resetSession,
      reload,
    })
    expect(reload).toHaveBeenCalledOnce()
  })
})
