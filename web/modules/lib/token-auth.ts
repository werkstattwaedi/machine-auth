// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState, useEffect, useCallback, useSyncExternalStore } from "react"
import {
  inMemoryPersistence,
  onAuthStateChanged,
  setPersistence,
  signInWithCustomToken,
  signOut as firebaseSignOut,
  type Auth,
} from "firebase/auth"
import { useFunctions, useFirebaseAuth } from "./firebase-context"
import { resolveBridgeBearer } from "./use-bridge"
import { untilServerReachable } from "./server-reachable"
import { settlesWithin } from "./settles-within"
import { rpcCallable } from "./rpc"
import type { FeatureFlagValues, KioskGreeting } from "@oww/shared"

export interface TokenUser {
  /**
   * The tapped badge's token id, or null when the kiosk session was
   * established without a badge (email-code sign-in — ADR-0022).
   */
  tokenId: string | null
  /**
   * The `picc` of the tap that opened this session: a later tap may fail
   * while the session lives on, and must not pass for having opened it.
   */
  tap?: string
  userId: string
  firstName?: string
  lastName?: string
  email?: string
  userType?: string
  /**
   * Whether the kiosk user holds an active membership. Server-derived from
   * the CMAC-verified verify_tag / verifyLoginCodeKiosk response; drives
   * member pricing for kiosk checkout (issue #358).
   */
  activeMembership?: boolean
  /**
   * The Workspace groups the account is in (ADR-0053), server-derived like
   * `activeMembership`: the check-in offers Freiwilligengruppe / Interne
   * Nutzung by them (CHK-51). A kiosk session never loads the users doc.
   */
  usageGroups?: string[]
  /** Feature flags of the account alone (ADR-0058), for `useFeatureFlags`. */
  featureFlags?: FeatureFlagValues
  /**
   * Epoch ms until which the kiosk session is OTP-elevated and may reach
   * the member area (ADR-0041); `null` for a plain badge-tap session.
   * Mirrors the `elevatedUntil` token claim (server-derived, never set
   * client-side).
   */
  elevatedUntil?: number | null
  /**
   * Whether the profile is complete (ACC-2), server-derived: else the
   * welcome onboarding runs first. A badge tap alone may not read the users
   * doc (#854), so the kiosk takes this from the session payload.
   */
  profileComplete?: boolean
  /**
   * What the greeting screen shows (#872). Only a badge tap that found no
   * open visit has one; the kiosk's own look at the open visit still decides
   * whether the screen appears (KIO-34).
   */
  greeting?: KioskGreeting | null
}

/**
 * An authentic-but-unregistered badge from the self-service stack: the tap
 * verified cryptographically but no `tokens/{id}` doc exists. The signed
 * voucher is the proof-of-tap the badge purchase callable requires.
 */
export interface UnregisteredBadge {
  tokenId: string
  badgeVoucher: string
}

interface UseTokenAuthResult {
  tokenUser: TokenUser | null
  /** True while verifying the tag and signing in */
  loading: boolean
  error: string | null
  /** The tap in the address has been used up: it can't be verified again. */
  tapUsed: boolean
  /** True when the current Firebase Auth session is a kiosk actsAs session */
  isTagAuth: boolean
  /** Set when the tapped badge is genuine but not registered to anyone. */
  unregisteredBadge: UnregisteredBadge | null
  /** Sign out of the kiosk-created Firebase Auth session */
  tagSignOut: () => Promise<void>
}

type VerifyTagResponse =
  | {
      registered?: true
      customToken: string
      tokenId: string
      userId: string
      firstName?: string
      lastName?: string
      email?: string
      userType?: string
      activeMembership?: boolean
      usageGroups?: string[]
      featureFlags?: FeatureFlagValues
      elevatedUntil?: number | null
      profileComplete?: boolean
      greeting?: KioskGreeting | null
    }
  | {
      registered: false
      tokenId: string
      badgeVoucher: string
    }

// Module-level dedup of in-flight verify_tag calls. The verifyTagCheckout
// endpoint enforces a strict SDM counter increase; a duplicate request with
// the same picc (e.g. React StrictMode double-mount, browser reload, or a
// bare network retry) would be rejected as a replay even though it's the
// same physical tap. Returning the same promise to all callers keeps the
// server-side defense intact while making the hook idempotent per tap.
const inflightVerifyByKey = new Map<string, Promise<VerifyTagResponse>>()

// Module-level store of the established kiosk session, shared by every
// useTokenAuth consumer (RootDispatcher, wizard). All mint paths — badge
// tap (this file's verify effect) and the email/SMS code sign-ins
// (checkin-signin.tsx) — publish here, so the wizard treats a code
// sign-in identically to a badge tap.
let kioskTokenUser: TokenUser | null = null
const kioskSessionListeners = new Set<() => void>()

function publishKioskSession(user: TokenUser | null): void {
  kioskTokenUser = user
  for (const listener of kioskSessionListeners) listener()
}

export function getKioskTokenUser(): TokenUser | null {
  return kioskTokenUser
}

export function subscribeKioskSession(listener: () => void): () => void {
  kioskSessionListeners.add(listener)
  return () => kioskSessionListeners.delete(listener)
}

const codeOf = (err: unknown) =>
  String((err as { code?: unknown } | null)?.code ?? "")

/** The server saw this tap and won't have it: used before, or not genuine. */
function isRefusedTap(err: unknown): boolean {
  return codeOf(err) === "functions/invalid-argument"
}

const NO_CONNECTION = new Set([
  "functions/internal",
  "functions/unavailable",
  "functions/deadline-exceeded",
  "auth/network-request-failed",
])

/** What the person can do about a tap that failed. The server's own words are
 * English and for the console. */
export function tapErrorMessage(err: unknown): string {
  if (NO_CONNECTION.has(codeOf(err))) {
    return "Keine Verbindung zum Server. Halte deinen Badge gleich nochmals an den Leser."
  }
  if (isRefusedTap(err)) return "Halte deinen Badge nochmals an den Leser."
  return "Halte deinen Badge nochmals an den Leser. Klappt es wieder nicht, hilft dir das Team vor Ort."
}

/**
 * The kiosk's sign-ins (badge, code, guest), one after the other (never
 * rejects). Firebase makes whichever finishes last the current user: a slow
 * one overtaken by the next person's would leave that person on screen and
 * the first one signed in.
 */
let signIns: Promise<void> = Promise.resolve()

/** How long the next sign-in waits for one that hangs. It must not overtake
 * it, so after that it gives up — a badge tap with a fresh page. */
export const SIGN_IN_WAIT_MS = 4_000

/** Signs in once the sign-ins before are done; not at all, but throwing, if
 * they hang. */
export async function signInInTurn(signIn: () => Promise<void>): Promise<void> {
  const previous = signIns
  let begun = false
  let withdrawn = false
  const turn = previous.then(async () => {
    if (withdrawn) return
    begun = true
    await signIn()
  })
  signIns = turn.catch(() => {})
  if (!(await settlesWithin(previous, SIGN_IN_WAIT_MS)) && !begun) {
    withdrawn = true
    throw new Error("Eine frühere Anmeldung hängt noch. Bitte nochmals versuchen.")
  }
  await turn
}

/**
 * Sign into Firebase with a kiosk custom token (synthetic uid + `actsAs`
 * claim) and publish the session to every useTokenAuth consumer.
 *
 * The kiosk session is short-lived and must not persist across tab/process
 * restarts. inMemoryPersistence applies to subsequent sign-ins on this Auth
 * instance; combined with the Electron partition wipe, a closed kiosk
 * window equals a closed session.
 *
 * `isCurrent` turning false (a newer tap) drops the session, also when that
 * happens while Firebase is signing in.
 */
export async function establishKioskSession(
  auth: Auth,
  customToken: string,
  tokenUser: TokenUser,
  isCurrent: () => boolean = () => true
): Promise<void> {
  await signInInTurn(async () => {
    if (!isCurrent()) return
    await setPersistence(auth, inMemoryPersistence)
    if (!isCurrent()) return
    await signInWithCustomToken(auth, customToken)
    if (!isCurrent()) {
      // Nobody may stay signed in unseen, nor another person be shown.
      publishKioskSession(null)
      await firebaseSignOut(auth)
      return
    }
    publishKioskSession(tokenUser)
  })
}

/**
 * Resolve user identity for the kiosk session. When `picc`/`cmac` are set
 * (NFC tag tap), verifies the tag via the backend and signs in; either way
 * it exposes the shared kiosk session (badge tap or email-code sign-in).
 */
export function useTokenAuth(
  picc: string | null,
  cmac: string | null
): UseTokenAuthResult {
  const functions = useFunctions()
  const auth = useFirebaseAuth()
  const tokenUser = useSyncExternalStore(subscribeKioskSession, getKioskTokenUser)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [usedTap, setUsedTap] = useState<string | null>(null)
  const [unregisteredBadge, setUnregisteredBadge] =
    useState<UnregisteredBadge | null>(null)

  const tagSignOut = useCallback(async () => {
    if (!getKioskTokenUser()) return
    publishKioskSession(null)
    await firebaseSignOut(auth)
  }, [auth])

  // A published session must never outlive its Firebase principal: if the
  // auth session dies externally (e.g. _wizard.tsx's mount-time signOut),
  // clear the store so no stale tokenUser drives pre-fill or pricing.
  // onAuthStateChanged fires immediately with the current state, so a
  // mount after an unobserved sign-out also cleans up.
  useEffect(
    () =>
      onAuthStateChanged(auth, (user) => {
        if (!user && getKioskTokenUser()) publishKioskSession(null)
      }),
    [auth]
  )

  useEffect(() => {
    if (!picc || !cmac) return

    setLoading(true)
    setError(null)

    let cancelled = false
    let reloading = false

    ;(async () => {
      try {
        // Before the check, which uses the tap up: should an earlier sign-in
        // hang, a fresh page can still make this very tap, without it.
        if (!(await settlesWithin(signIns, SIGN_IN_WAIT_MS))) {
          if (cancelled) return
          reloading = true
          await untilServerReachable({ stillWanted: () => !cancelled })
          if (cancelled) return
          window.location.reload()
          return
        }
        if (cancelled) return
        const cacheKey = `${picc}|${cmac}`
        let pending = inflightVerifyByKey.get(cacheKey)
        if (!pending) {
          pending = (async () => {
            // Goes through the authCall dispatcher like every other web
            // callable, so CORS is handled by the Firebase SDK. The kiosk
            // bearer (soft revocation/audit gate) rides in the payload — the
            // Electron bridge supplies it; a normal browser sends none.
            const bearer = await resolveBridgeBearer()
            const verifyTagCheckout = rpcCallable<
              { picc: string; cmac: string; bearer?: string },
              VerifyTagResponse
            >(functions, "authCall", "verifyTagCheckout")
            const res = await verifyTagCheckout({
              picc,
              cmac,
              bearer: bearer ?? undefined,
            })
            return res.data
          })()
          inflightVerifyByKey.set(cacheKey, pending)
          // Drop the cache entry once settled so a fresh tap (after tagSignOut)
          // can re-issue. Failures also clear so a retry with the same picc
          // re-attempts the verify rather than being stuck on the prior error.
          const forget = () => {
            if (inflightVerifyByKey.get(cacheKey) === pending) {
              inflightVerifyByKey.delete(cacheKey)
            }
          }
          // Not `finally`: its promise would reject too, with nobody listening.
          pending.then(forget, forget)
        }
        const data = await pending
        if (cancelled) return
        setUsedTap(picc)

        // An authentic pre-personalized badge with no owner: no session to
        // establish — surface it so the wizard can offer the self-service
        // purchase (or a sign-in-first prompt).
        if (data.registered === false) {
          setUnregisteredBadge({
            tokenId: data.tokenId,
            badgeVoucher: data.badgeVoucher,
          })
          return
        }

        // Sign into Firebase Auth so Firestore rules allow reads/writes.
        // The custom token uses a synthetic UID with `actsAs` claim — see
        // functions/src/checkout/verify_tag.ts.
        const tokenUser: TokenUser = {
          tokenId: data.tokenId,
          tap: picc,
          userId: data.userId,
          firstName: data.firstName,
          lastName: data.lastName,
          email: data.email,
          userType: data.userType,
          activeMembership: data.activeMembership,
          usageGroups: data.usageGroups,
          featureFlags: data.featureFlags,
          elevatedUntil: data.elevatedUntil ?? null,
          profileComplete: data.profileComplete,
          greeting: data.greeting ?? null,
        }
        await establishKioskSession(
          auth,
          data.customToken,
          tokenUser,
          () => !cancelled
        )
      } catch (err) {
        if (cancelled) return
        console.error("badge tap failed:", err)
        if (isRefusedTap(err)) setUsedTap(picc)
        setError(tapErrorMessage(err))
      } finally {
        if (!cancelled && !reloading) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [picc, cmac, functions, auth])

  return {
    tokenUser,
    loading,
    error,
    tapUsed: !!picc && usedTap === picc,
    isTagAuth: tokenUser !== null,
    unregisteredBadge,
    tagSignOut,
  }
}
