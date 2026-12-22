// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState } from "react"
import {
  defaultStringifySearch,
  useLocation,
  useNavigate,
} from "@tanstack/react-router"
import { signOut } from "firebase/auth"
import { toast } from "sonner"
import {
  useBridge,
  resolveBridgeBearer,
  type ResetSessionOptions,
} from "@modules/lib/use-bridge"
import { useFirebaseAuth, useFunctions } from "@modules/lib/firebase-context"
import { untilServerReachable } from "@modules/lib/server-reachable"
import { rpcCallable } from "@modules/lib/rpc"
import { getKioskTokenUser } from "@modules/lib/token-auth"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@modules/components/ui/alert-dialog"
import {
  getKioskSessionState,
  saveEditsBeforeWipe,
  startPendingVisit,
  UNSAVED_NOTE,
} from "./checkout/kiosk-session-guard"
import { reportBadgeTap } from "./checkout/kiosk-idle-dialog"
import {
  claimForBadge,
  holdResetFor,
  isBadgeTakingOver,
  pageIsReplaced,
  TAP_CHECK_TIMEOUT_MS,
  pendingReset,
  wipeStep,
} from "./checkout/page-replacement"
import { settlesWithin } from "@modules/lib/settles-within"
import { leaveStill, readyForStill } from "./checkout/page-still"
import {
  BadgePurchaseDialog,
  type BadgePurchaseOffer,
} from "./checkout/badge-purchase-dialog"

// A tap that can't even be routed (NDEF read failed, or the URL lacks the
// SDM params) used to be silently swallowed — the kiosk gave zero feedback
// and users assumed the reader was broken. Surface it as a toast; the
// verify-in-progress feedback lives in TagAuthOverlay.
const UNREADABLE_TAG_MESSAGE =
  "Badge konnte nicht gelesen werden. Bitte nochmals auflegen."

// Mirrors the server's already-exists rejection in badge/purchase.ts — the
// tap is acknowledged without opening a doomed purchase dialog (issue #515).
const BADGE_ALREADY_IN_CHECKOUT_MESSAGE =
  "Dieser Badge ist bereits im Checkout."

interface PendingTag {
  picc: string
  cmac: string
  // Was the session being interrupted already identified (signed-in account
  // or authenticated badge)? Decides which confirmation to show:
  //   - identified: a real badge→badge handoff — the open visit survives and
  //     reappears when its badge is tapped, so the benign black confirm is
  //     honest.
  //   - anonymous: a first badge tap upgrading an anon visit — confirming
  //     discards the in-progress checkout for good (no badge ties to it), so
  //     the dialog must be honest about the loss and use the red destructive
  //     confirm, matching "Neuer Checkout" (issue #468).
  identified: boolean
  // Name of the current (identified) visitor, when known — so the handoff
  // dialog can say whose visit is being parked. Null for anonymous sessions
  // (which use the discard copy and never show a name) or when no name is on
  // record. The NEW badge's name is NOT available here: it isn't verified
  // until the post-confirm reload (verifying twice would burn the SDM
  // counter, see the routing note above), so we can only name the visitor
  // being interrupted, not the one tapping in.
  holderName: string | null
  // The interrupted visitor is on the greeting or on /checkin and has NOT
  // started a visit. Switching
  // loses what is on the screen, and they may think their visit started —
  // so ask with copy that says so, even when nothing is "preservable".
  notStarted?: boolean
  /** On the greeting, where nothing can have been entered. */
  onGreeting?: boolean
  holderFirstName?: string | null
  /** Something on the screen isn't on the stored visit yet. */
  unsaved?: boolean
}

/**
 * Confirmed badge switch: wipe the Electron partition (previous user's
 * Firebase Auth + IndexedDB) and hard-reload straight into a /checkin that
 * carries the NEW tag's params — the fresh page verifies the new badge with
 * zero leftover React/Firebase state from the previous session. The picc/
 * cmac were never verified before the dialog, so the SDM counter is clean.
 *
 * Dependency-injected (same pattern as start-over.ts) for unit testing.
 */
export async function confirmTagSwitch(deps: {
  // Only the verified-later SDM params matter to the reload — the dialog's
  // identified/anonymous framing is consumed before we get here.
  tag: Pick<PendingTag, "picc" | "cmac">
  resetSession: (opts?: ResetSessionOptions) => Promise<void>
  reload: (target: string) => void
  /** First name of the visitor whose visit was just started — the next
   * badge's screen confirms it (issue #732). */
  startedHint?: string | null
  /** Until the badges tapped so far are looked up. */
  lookups?: () => Promise<unknown>
  /** A guest's visit is thrown away: its last edits needn't be stored. */
  discard?: boolean
  /** Ends the session on this page, should it have to stay for lack of a
   * network. */
  signOut?: () => Promise<void>
}): Promise<void> {
  // The router's own spelling: it reads a bare number as one.
  const search = defaultStringifySearch({
    kiosk: "",
    picc: deps.tag.picc,
    cmac: deps.tag.cmac,
    started: deps.startedHint || undefined,
  })
  const target = `/checkin${search}`
  const isNewest = claimForBadge(target, deps.startedHint ?? null)
  if (!deps.discard) await saveEditsBeforeWipe()
  // keepWindowOpen: the user who just tapped is standing at the kiosk —
  // skipping the reset's default autohide keeps the window in front while
  // the reload below lands on /checkin (issue #516).
  await wipeStep("bridge.resetSession", () =>
    deps.resetSession({ keepWindowOpen: true })
  )
  // Another badge was tapped meanwhile: the page is theirs.
  if (!isNewest()) return
  await untilServerReachable({
    stillWanted: isNewest,
    handsOver: true,
    onWait: () => void (deps.signOut && wipeStep("signOut", deps.signOut)),
  })
  if (!isNewest()) return
  await readyForStill()
  // One tapped by now may take over yet.
  await deps.lookups?.()
  if (!isNewest()) return
  leaveStill()
  pageIsReplaced()
  deps.reload(target)
}

/**
 * Kiosk-mode bridge listener. When an NFC tag is read by the Electron
 * hardware bridge, parse `picc`/`cmac` from the tag's NDEF URL and route
 * the visitor to `/checkin` with those params — in place for an anonymous
 * session, via wipe + hard reload for an identified one (see below).
 *
 * Issue #314 (option 2 in plan §F): the Electron renderer used to do
 * `webview.src = …` which forced a full page reload on every tap. The
 * client-side `navigate(...)` keeps that cheap path for the anonymous
 * first tap, where there is no previous principal to leak.
 *
 * Issue #420: navigate straight to the wizard's canonical tag entry
 * (`/checkin`), NOT the `/` dispatcher. Going via `/` verifies the tag
 * there (RootDispatcher's `useTokenAuth`) AND again in the wizard — but
 * each physical tap yields exactly one SDM counter value, and
 * `verify_tag.ts` enforces strict counter monotonicity. The second
 * verify is rejected as a replay, leaving the wizard with `tokenUser =
 * null` / `isTagAuth = false` (neither tag- nor anon-identified), so the
 * badge tap has no effect and only a manual "Neuer Checkout" recovers.
 * Routing to `/checkin` keeps the single wizard-side verify, consuming
 * the counter once. This mirrors the canonical entry the NFC e2e test
 * documents.
 *
 * Session protection: when the wizard reports in-progress state worth
 * keeping (open checkout, cart items, typed-in persons — the same
 * `hasPreservableState` the idle watcher uses), a tap does NOT navigate
 * straight away. A confirmation dialog asks whether to end the current
 * session; confirming wipes the bridge partition and hard-reloads into
 * /checkin with the new tag's params, so nothing of the previous user
 * leaks into the new session.
 *
 * Only an anonymous session is ever switched in place. A tap over an
 * identified one with nothing to keep skips the dialog but still takes the
 * wipe + reload: switching principal inside a live page left listeners
 * bound to the previous member, and their family roster and (missing) open
 * visit leaked into the next session (issue #689).
 *
 * Taps in the member area (`/account/*`) are ignored: it is reached only
 * through an elevated sign-in, the badge flows (switch, purchase) belong to
 * the wizard, and a tap must not silently wipe what the member is editing.
 * The member area's own idle watcher still ends the session.
 *
 * While the greeting's "Besuch starten" is still filling (KIO-6), a registered
 * badge starts that visit first and then switches without asking (the next
 * screen confirms the start). With no countdown running and nothing started —
 * on the greeting or the check-in —, a tap asks "Benutzer wechseln?", even
 * with nothing entered. The greeted person's own badge read once more (it
 * wobbles on the reader) does nothing, and neither does the holder's own on any
 * other page, up to the confirmation of a finished checkout.
 *
 * A tap while the kiosk is being reset goes to a fresh page of its own
 * (page-replacement.ts).
 */
export function BridgeNfcRouter() {
  const bridge = useBridge()
  const functions = useFunctions()
  const auth = useFirebaseAuth()
  const navigate = useNavigate()
  // Read at tap time without re-registering the NFC listener on every
  // navigation.
  const { pathname, search } = useLocation()
  const pathnameRef = useRef(pathname)
  useEffect(() => {
    pathnameRef.current = pathname
  }, [pathname])
  // Whose visit was started, not told yet: their successor's page never got
  // that far.
  const untold = (search as { started?: string } | undefined)?.started
  const untoldRef = useRef(untold)
  useEffect(() => {
    untoldRef.current = untold
  }, [untold])
  // Badges are looked up side by side: what counts is the order of the taps,
  // not of the answers. A tap that led nowhere doesn't hold up an older one.
  const tapCount = useRef(0)
  const lastTapUsed = useRef(0)
  /** Badges being looked up. Only that: what follows may be a switch itself. */
  const lookups = useRef(new Set<Promise<unknown>>())
  /** Hand-offs under way: a visit is being started for the next badge. */
  const handOffs = useRef(0)
  const startedFor = useRef<string | null>(null)
  /** The switch that was confirmed; its dialog stays up until the reload. */
  const [switching, setSwitching] = useState<PendingTag | null>(null)
  const [pendingTag, setPendingTag] = useState<PendingTag | null>(null)
  const [badgeOffer, setBadgeOffer] = useState<BadgePurchaseOffer | null>(null)
  const [signInFirstOpen, setSignInFirstOpen] = useState(false)

  /** The newest tap leads somewhere: nothing about an older one stays. */
  const takeOver = (tap: number) => {
    lastTapUsed.current = tap
    // Whoever asks "Bist du noch da?" has the answer, and must not reset the
    // page under what this tap opens. The timer starts over for that.
    reportBadgeTap()
    setPendingTag(null)
    setSignInFirstOpen(false)
  }

  const { resetSession } = bridge
  const switchTo = useCallback(
    (
      to: Omit<
        Parameters<typeof confirmTagSwitch>[0],
        "resetSession" | "reload" | "signOut" | "lookups"
      >
    ) =>
      confirmTagSwitch({
        ...to,
        startedHint: to.startedHint ?? untoldRef.current,
        resetSession,
        reload: (target) => window.location.replace(target),
        signOut: () => signOut(auth),
        lookups: async () => {
          await settlesWithin(
            Promise.allSettled([...lookups.current]),
            TAP_CHECK_TIMEOUT_MS
          )
          // Its tap goes first: what it leads to is claimed by then.
          await new Promise((resolve) => setTimeout(resolve))
        },
      }),
    [resetSession, auth]
  )

  useEffect(() => {
    if (!bridge.available) return
    if (!bridge.features.includes("nfc")) return

    // Outside the wizard (e.g. /login, /checkout/$id) no guard is
    // registered; the signed-in principal itself still marks the session
    // identified.
    const currentSession = () => {
      const wizardSession = getKioskSessionState()
      const signedIn = auth.currentUser != null && !auth.currentUser.isAnonymous
      return {
        ...wizardSession,
        identified: wizardSession.identified || signedIn,
      }
    }

    const lookUpTag = async (picc: string, cmac: string) => {
      const bearer = await resolveBridgeBearer()
      const probeTag = rpcCallable<
        { picc: string; cmac: string; bearer?: string },
        { tokenId: string; registered: boolean; badgeVoucher?: string }
      >(functions, "authCall", "probeTag")
      return probeTag({ picc, cmac, bearer: bearer ?? undefined })
    }

    /**
     * Mid-session tap: before choosing which confirmation to show, ask the
     * server whether the badge is registered at all — WITHOUT consuming the
     * one-shot SDM counter (probeTag does no counter advance, issue #420).
     * An unregistered self-service badge must NOT trigger the switch/discard
     * dialog: the session stays untouched and we offer the purchase instead.
     */
    const probeMidSessionTap = async (
      picc: string,
      cmac: string,
      tap: number
    ) => {
      const overtaken = () => lastTapUsed.current > tap
      try {
        const lookup = lookUpTag(picc, cmac)
        lookups.current.add(lookup)
        const { data } = await lookup.finally(() =>
          lookups.current.delete(lookup)
        )
        if (overtaken()) return
        // As it is now, not at the tap: the person may have gone on to the
        // check-in, or the reset begun.
        const session = currentSession()
        const reset = pendingReset()
        const holder = reset ? reset.tokenId : getKioskTokenUser()?.tokenId
        // The holder's own badge once more: there is nobody to switch to. On a
        // finished checkout, or after a reset other than the one that ends a
        // start or a trial, the tap is meant: they are back. (A code sign-in
        // holds no badge to compare with.)
        const justDone = reset?.hints.startedHint || reset?.hints.triedHint
        if (
          holder === data.tokenId &&
          (reset ? justDone : !session.committed)
        ) {
          if (!reset) reportBadgeTap()
          return
        }
        takeOver(tap)
        // One for the same badge stays, see below.
        setBadgeOffer((offer) =>
          offer?.tokenId === data.tokenId ? offer : null
        )
        // This page is on its way out: the newest tap, of whatever badge, is
        // the next page's.
        if (reset || isBadgeTakingOver()) {
          await switchTo({
            tag: { picc, cmac },
            startedHint: reset?.hints.startedHint ?? startedFor.current,
          })
          return
        }
        // Issue #732: the previous visitor's "Besuch starten" countdown is
        // running — they walked off trusting it. Start their visit now, then
        // switch without asking; the next screen confirms the start. An
        // unregistered badge doesn't set that off, but it can't stop it either:
        // the session ends, and the offer comes on the next page.
        const unregistered = !data.registered && !!data.badgeVoucher
        if (session.autoStartPending && (!unregistered || handOffs.current)) {
          let started = false
          handOffs.current++
          try {
            startedFor.current = await startPendingVisit()
            started = true
          } catch {
            if (overtaken()) return
            // The start failed or timed out (already toasted): nothing is
            // known to be started, so ask like for any unstarted check-in.
            if (!unregistered) {
              setPendingTag({
                picc,
                cmac,
                identified: session.identified,
                holderName: session.holderName,
                notStarted: true,
                onGreeting: session.onGreeting,
                holderFirstName: session.holderFirstName,
              })
              return
            }
          } finally {
            handOffs.current--
          }
          if (overtaken()) return
          if (started) {
            await switchTo({
              tag: { picc, cmac },
              startedHint: startedFor.current,
            })
            return
          }
        }
        if (unregistered && data.badgeVoucher) {
          // Already a line item in the open checkout (post-purchase re-tap):
          // re-offering could only end in the server's already-exists
          // rejection, so tell the user directly instead of opening the
          // dialog (issue #515). Removing the badge from the cart makes the
          // offer available again.
          if (session.badgeTokenIds.includes(data.tokenId)) {
            toast.info(BADGE_ALREADY_IN_CHECKOUT_MESSAGE)
            return
          }
          const badgeVoucher = data.badgeVoucher
          if (session.identified) {
            // Each physical tap mints a FRESH voucher for the same badge,
            // and the purchase dialog keys its dry-run quote on the voucher
            // — an unconditional set would reset an already-open dialog back
            // to the price spinner (or reopen a just-closed one) on a
            // same-badge re-tap (issue #515). Preserve state identity for
            // the same badge; a different badge replaces the offer (newest
            // badge wins, matching the pendingTag policy below).
            setBadgeOffer((prev) =>
              prev && prev.tokenId === data.tokenId
                ? prev
                : { tokenId: data.tokenId, badgeVoucher }
            )
          } else {
            // Anonymous with in-progress work: buying needs a sign-in,
            // which would discard the anon session — don't offer either,
            // just explain. The visit in progress stays untouched.
            setSignInFirstOpen(true)
          }
          return
        }
        // Registered badge over an identified session with nothing to keep:
        // no question to ask, but never switch principal in place.
        if (!session.preservable && !session.onCheckinScreen) {
          await switchTo({
            tag: { picc, cmac },
          })
          return
        }
        // What is complete is stored first: the dialog tells of the rest.
        // A guest's visit is thrown away as a whole.
        const saved = !session.identified || (await saveEditsBeforeWipe())
        if (overtaken()) return
        // Registered badge — the existing switch/discard confirmation.
        setPendingTag({
          picc,
          cmac,
          identified: session.identified,
          holderName: session.holderName,
          notStarted: session.onCheckinScreen,
          onGreeting: session.onGreeting,
          holderFirstName: session.holderFirstName,
          unsaved: !saved,
        })
      } catch (err) {
        console.error("probeTag failed:", err)
        toast.error(UNREADABLE_TAG_MESSAGE)
      }
    }

    return bridge.onNfcTag(({ url }) => {
      const tap = ++tapCount.current
      if (pathnameRef.current.startsWith("/account")) return
      if (!url) {
        toast.error(UNREADABLE_TAG_MESSAGE)
        return
      }
      try {
        const parsed = new URL(url)
        const picc =
          parsed.searchParams.get("picc") ?? parsed.searchParams.get("e")
        const cmac =
          parsed.searchParams.get("cmac") ?? parsed.searchParams.get("m")
        if (!picc || !cmac) {
          toast.error(UNREADABLE_TAG_MESSAGE)
          return
        }
        // A session worth protecting, or one tied to a person — probe
        // first (registered → confirm switch/discard, or a plain wipe +
        // reload when there is nothing to keep; unregistered → purchase
        // offer or sign-in-first notice). A later tap while a dialog is up
        // replaces the pending state (the newest badge wins). Capture
        // whether that session was already identified so the switch dialog
        // can be honest about whether the open visit survives (identified
        // handoff) or is lost for good (anonymous upgrade — issue #468).
        const session = currentSession()
        // The terminal is waiting for, or running, a payment: switching now
        // would leave it running for a session that's gone (ADR-0051).
        if (session.paymentInProgress) {
          toast.info("Bitte schliesse zuerst die Zahlung am Terminal ab.")
          return
        }
        // A guest's committed checkout (CHK-22) is closed: nothing to keep,
        // but the wizard still holds the guest's persons, so switch with
        // the wipe + reload rather than in place (issues #769/#752). The
        // fresh page handles a registered or unregistered badge like the
        // start screen does.
        if (session.committed && !session.identified) {
          takeOver(tap)
          void switchTo({
            tag: { picc, cmac },
          })
          return
        }
        if (
          session.preservable ||
          session.identified ||
          pendingReset() ||
          isBadgeTakingOver()
        ) {
          holdResetFor(probeMidSessionTap(picc, cmac, tap))
          return
        }
        // TanStack Router types the `search` shape per route. We're forcing
        // navigation to `/checkin` regardless of the current route, so cast
        // to the permissive shape the checkin route validates against.
        // (An unregistered badge surfaces there through the wizard's single
        // verify → BadgeOfferCoordinator.)
        takeOver(tap)
        navigate({
          to: "/checkin",
          search: ((now: Record<string, unknown>) => ({
            picc,
            cmac,
            kiosk: "",
            // Not yet told by the start screen: the greeting does.
            started: now.started,
          })) as never,
          replace: true,
        })
      } catch (err) {
        console.error("Failed to parse NFC URL:", err)
        toast.error(UNREADABLE_TAG_MESSAGE)
      }
    })
  }, [
    bridge.available,
    bridge.features,
    bridge.onNfcTag,
    switchTo,
    navigate,
    functions,
    auth,
  ])

  const dialogs = (
    <>
      <BadgePurchaseDialog
        offer={badgeOffer}
        onClose={() => setBadgeOffer(null)}
      />
      <AlertDialog open={signInFirstOpen}>
        <AlertDialogContent data-testid="badge-signin-first-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Neuer Badge erkannt</AlertDialogTitle>
            <AlertDialogDescription>
              Dieser Badge gehört noch niemandem. Schliesse zuerst den
              laufenden Checkout ab und melde dich dann an, um ihn zu kaufen.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction onClick={() => setSignInFirstOpen(false)}>
              Verstanden
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )

  if (!pendingTag) return dialogs

  // Anonymous upgrade: confirming discards the in-progress visit for good —
  // be honest about the loss and make the confirm red/destructive, matching
  // the "Neuer Checkout" flow (start-over-button.tsx). Identified handoff:
  // the open visit survives and reappears when its own badge is tapped, so
  // the benign black confirm and reassuring copy are correct.
  const anonymous = !pendingTag.identified
  const notStarted = !anonymous && !!pendingTag.notStarted

  return (
    <>
      {dialogs}
      <AlertDialog open>
      <AlertDialogContent onEscapeKeyDown={(e) => e.preventDefault()}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {anonymous
              ? "Laufenden Checkout verwerfen?"
              : "Benutzer wechseln?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {anonymous ? (
              <>
                Der neue Badge beginnt eine neue Sitzung. Der bisherige
                Checkout wird verworfen.
              </>
            ) : notStarted ? (
              <>
                {pendingTag.holderFirstName
                  ? `${pendingTag.holderFirstName} hat noch keinen Besuch gestartet.`
                  : "Es wurde noch kein Besuch gestartet."}
                {!pendingTag.onGreeting &&
                  " Wenn du wechselst, gehen die Angaben auf diesem Bildschirm verloren."}
              </>
            ) : pendingTag.holderName ? (
              <>
                Der Besuch von {pendingTag.holderName} ist zwischengespeichert
                und kann später durch erneutes Auflegen des Badges
                abgeschlossen werden.
                {pendingTag.unsaved && ` ${UNSAVED_NOTE}`}
              </>
            ) : (
              <>
                Der offene Besuch ist zwischengespeichert und kann später durch
                erneutes Auflegen des Badges abgeschlossen werden.
                {pendingTag.unsaved && ` ${UNSAVED_NOTE}`}
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogAction
            variant="outline"
            disabled={switching === pendingTag}
            onClick={() => setPendingTag(null)}
          >
            Abbrechen
          </AlertDialogAction>
          <AlertDialogAction
            variant={anonymous ? "destructive" : "default"}
            disabled={switching === pendingTag}
            onClick={() => {
              // The greeting itself shows that the page changes hands.
              if (getKioskSessionState().onGreeting) setPendingTag(null)
              else setSwitching(pendingTag)
              void switchTo({
                tag: pendingTag,
                discard: anonymous,
              })
            }}
          >
            {anonymous ? "Verwerfen" : "Benutzer wechseln"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
