// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import {
  reachableSteps,
  showNoCheckoutGate,
  wizardStep,
} from "@/components/checkout/wizard-gate"
import { StepNavProvider } from "@/components/checkout/step-nav"
import {
  useStepNav,
  type StepPath,
} from "@/components/checkout/step-nav-context"
import {
  createFileRoute,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router"
import { z } from "zod/v4/mini"
import { useShownEmail } from "@/components/checkout/use-shown-email"
import { signOut } from "firebase/auth"
import { useAuth, isProfileComplete } from "@modules/lib/auth"
import { useFirebaseAuth } from "@modules/lib/firebase-context"
import { usePricingConfig } from "@modules/lib/workshop-config"
import { WALL_RIDER_CLASS } from "@modules/components/greeting/greeting-wall"
import { cn } from "@modules/lib/utils"
import { PageLoading } from "@modules/components/page-loading"
import { EmptyState } from "@modules/components/empty-state"
import { AlertTriangle, Loader2 } from "lucide-react"
import { WizardProvider, useWizardContext } from "@/components/checkout/wizard-context"
import { CheckoutProgress } from "@/components/checkout/checkout-progress"
import { StaleCheckoutBanner } from "@/components/checkout/stale-checkout-banner"
import { LegacyRedirectBanner } from "@/components/checkout/legacy-redirect-banner"
import { StartOverConfirm } from "@/components/checkout/start-over-confirm"
import { useStartOverMenuEntry } from "@/components/checkout/start-over-menu-entry"
import { KioskGreeting } from "@/components/checkout/kiosk-greeting"
import { takeStillDown } from "@/components/checkout/page-still"
import { useKioskGreeting } from "@/components/checkout/kiosk-greeting-context"
import { KioskInactivityWatcher } from "@/components/checkout/kiosk-inactivity-watcher"
import { NoCheckoutGate } from "@/components/checkout/no-checkout-gate"
import {
  getKioskTokenUser,
  subscribeKioskSession,
} from "@modules/lib/token-auth"
import { WelcomeOnboarding } from "@/components/account/welcome-onboarding"
import { KioskWelcomeOnboarding } from "@/components/account/kiosk-welcome-onboarding"
import { TagAuthOverlay } from "@/components/checkout/tag-auth-overlay"
import { TagVisitRedirect } from "@/components/checkout/tag-visit-redirect"
import { EditsSaveGuard } from "@/components/checkout/edits-save-guard"
import { BadgeOfferCoordinator } from "@/components/checkout/badge-offer-coordinator"
import { AccountMenu } from "@/components/account/account-menu"
import { AppHeader } from "@modules/components/app-header/app-header"
import { AppMenu } from "@modules/components/app-header/app-menu"
import { HELP_MENU_ENTRY } from "@/lib/help-links"

const wizardSearchSchema = z.object({
  picc: z.optional(z.string()),
  cmac: z.optional(z.string()),
  kiosk: z.optional(z.string()),
  /** Set by `/visit/add/*` redirects when a QR is scanned cold (no
   * open checkout). /checkin shows a "re-scan after check-in" banner. */
  rescan: z.optional(z.string()),
  /** First name of the visitor whose kiosk visit was just started — the
   * start screen confirms it with a toast (issue #732). */
  started: z.optional(z.string()),
  /** First name of someone who left the greeting without a visit (KIO-37). */
  tried: z.optional(z.string()),
  /** Present when a kiosk visit was just cancelled — the start screen
   * confirms that too (KIO-40). */
  cancelled: z.optional(z.string()),
  /** `legacy` when the old checkout forwarded the visitor here — shows the
   * "Willkommen im neuen Checkout" banner. */
  from: z.optional(z.string()),
  /** `return`: back from Wallee's payment page, whatever the result
   * (`VISIT_PAYMENT_RETURN_PATH`, ADR-0056). */
  payment: z.optional(z.string()),
})

const STEP_PATHS: readonly StepPath[] = ["/checkin", "/visit", "/checkout"]

export const Route = createFileRoute("/_wizard")({
  validateSearch: wizardSearchSchema,
  component: WizardLayout,
})

function WizardLayout() {
  const auth = useFirebaseAuth()
  const { user, userDoc, loading, userDocLoading, sessionKind } = useAuth()
  const shownEmail = useShownEmail()
  const { picc, cmac, kiosk, payment } = Route.useSearch()
  const isKiosk = kiosk !== undefined
  const { data: pricingConfig, loading: loadingConfig, configError } =
    usePricingConfig()

  // Clear a stale REAL Firebase session on mount in kiosk mode — a
  // persistent login has no business on the shared terminal. A kiosk
  // (`tag:`) session is deliberately kept: since ADR-0041 the visitor
  // returns here from /account with their session intact, and the chrome's
  // "Neuer Checkout" wipes through startOver (signOut + partition reset)
  // rather than relying on this mount effect.
  useEffect(() => {
    const current = auth.currentUser
    if (isKiosk && !picc && !cmac && current && !current.uid.startsWith("tag:")) {
      signOut(auth)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The page before this one left a still of itself: from here on there is
  // something to see below it.
  useEffect(() => {
    if (!loadingConfig) void takeStillDown()
  }, [loadingConfig])

  // Imported/incomplete members get the "Willkommen" onboarding as a blocking
  // overlay on top of the live checkout (not a redirect away). Tag-auth
  // sessions get the kiosk flavor below instead.
  const isAccountLoggedIn = sessionKind === "real" && !picc
  const profileLoading = loading || userDocLoading
  const needsOnboarding =
    isAccountLoggedIn &&
    !profileLoading &&
    userDoc &&
    !isProfileComplete(userDoc)

  // Latch so the overlay stays mounted through all four steps even after
  // step 3 records terms (which flips isProfileComplete). Cleared only when
  // the member finishes (onDone). Set during render (guarded) rather than in
  // an effect to avoid a cascading-render lint/perf hit.
  const [onboardingActive, setOnboardingActive] = useState(false)
  const [onboardingDone, setOnboardingDone] = useState(false)
  if (needsOnboarding && !onboardingActive) setOnboardingActive(true)
  const showOnboarding = onboardingActive && !onboardingDone

  // Kiosk flavor (issue #595): an unclaimed member's badge tap or email-code
  // sign-in establishes the actsAs session first; the wizard then runs the
  // same onboarding with callable-based persistence. The component decides
  // from the session payload (`profileComplete`, #854) and renders null once
  // the profile is complete.
  const kioskTokenUser = useSyncExternalStore(
    subscribeKioskSession,
    getKioskTokenUser,
  )

  if (isAccountLoggedIn && profileLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin" />
      </div>
    )
  }

  if (loadingConfig) {
    return <PageLoading />
  }

  if (configError || !pricingConfig) {
    return (
      <EmptyState
        icon={AlertTriangle}
        title="Konfigurationsfehler"
        description={
          configError
            ? `Preiskonfiguration ungültig: ${configError}. Bitte Admin kontaktieren.`
            : "Preiskonfiguration konnte nicht geladen werden. Bitte Admin kontaktieren."
        }
      />
    )
  }

  // Header identity: the account login's doc name, or — for a kiosk
  // session — the server-provided pre-fill name (no auth-context doc until
  // the session is elevated, ADR-0041).
  const headerName =
    userDoc?.name ||
    (sessionKind === "tag" && kioskTokenUser
      ? `${kioskTokenUser.firstName ?? ""} ${kioskTokenUser.lastName ?? ""}`.trim() || null
      : null)
  const headerUserId = userDoc?.id ?? kioskTokenUser?.userId
  // Issue #668: a badge session without a code shows the address masked,
  // as the step-up dialog does — a found badge must not reveal it (ACC-9).
  const kioskEmail = kioskTokenUser?.email || null
  const headerEmail =
    sessionKind === "tag"
      ? kioskEmail && shownEmail(kioskEmail)
      : user?.email ?? userDoc?.email ?? null

  const accountMenu = headerName ? (
    <AccountMenu
      name={headerName}
      email={headerEmail}
      userId={headerUserId}
      // The header identity then routes through the step-up dialog before
      // opening the member area (ADR-0041).
      kioskSession={sessionKind === "tag"}
    />
  ) : null

  return (
    <WizardProvider
      picc={picc}
      cmac={cmac}
      kiosk={isKiosk}
      paymentReturned={payment === "return"}
      pricingConfig={pricingConfig}
    >
      <StepNavProvider>
        <KioskGreeting menu={accountMenu}>
          <WizardChrome accountMenu={accountMenu} />
        </KioskGreeting>
      </StepNavProvider>
      <EditsSaveGuard />
      <KioskInactivityWatcher />
      <TagAuthOverlay />
      <TagVisitRedirect />
      <BadgeOfferCoordinator />
      {showOnboarding && (
        <WelcomeOnboarding onDone={() => setOnboardingDone(true)} />
      )}
      {sessionKind === "tag" && kioskTokenUser && (
        <KioskWelcomeOnboarding
          key={kioskTokenUser.userId}
          tokenUser={kioskTokenUser}
        />
      )}
    </WizardProvider>
  )
}

/**
 * Renders the wizard chrome (header, "Self-Checkout" title, progress
 * indicator, stale banner, current step via Outlet) OR — when the
 * visitor lands directly on /visit or /checkout without an open
 * checkout — strips the chrome and shows the NoCheckoutGate dialog
 * against a blank page. The progress indicator is intentionally hidden
 * for that case: there's no step to be "on" yet.
 */
function WizardChrome({
  accountMenu,
}: {
  /** The signed-in person's menu; null for a guest. */
  accountMenu: ReactNode
}) {
  const { pathname } = useLocation()
  const navigate = useNavigate({ from: Route.fullPath })
  const { from } = Route.useSearch()
  const {
    openCheckout,
    pendingCheckout,
    paymentData,
    paymentChoice,
    setPaymentChoice,
    clearPayment,
    submitting,
    terminal,
    abortTerminalPayment,
    webPayment,
    clearWebPayment,
    kiosk,
  } = useWizardContext()
  const { canContinue, goForward } = useStepNav()
  const { phase: greetingPhase, startScreen } = useKioskGreeting()
  // A finished checkout's confirmation must not greet the next visit: a
  // signed-in person leaves it via "Fertig" without a reset, so forget it
  // as soon as the wizard is anywhere but /checkout.
  useEffect(() => {
    if ((paymentData || paymentChoice || terminal) && !pathname.startsWith("/checkout")) {
      clearPayment()
    }
  }, [pathname, paymentData, paymentChoice, terminal, clearPayment])
  // The same for an online payment, but only on leaving /checkout: one found
  // paid while the person is on another step is on its way there.
  const lastPath = useRef(pathname)
  useEffect(() => {
    const left = lastPath.current.startsWith("/checkout") && !pathname.startsWith("/checkout")
    lastPath.current = pathname
    if (left && webPayment) clearWebPayment()
  }, [pathname, webPayment, clearWebPayment])
  // Leaving for Wallee's page still belongs to step 3, except on the way out
  // of a failed payment's screen.
  const leavingForWallee = webPayment?.phase === "starting"
  const onlineResult = !!webPayment && (!leavingForWallee || webPayment.retry === true)
  const gateState = {
    pathname,
    hasOpenCheckout: !!openCheckout,
    pendingCheckout,
    paymentChosen: !!paymentChoice,
    // A terminal payment holds the page from its first attempt on: Wallee
    // may close the checkout any time after the tap (ADR-0051).
    committed: !!paymentData || !!terminal || onlineResult,
    submitting: submitting || leavingForWallee,
  }
  // /checkout is step 3 until a payment card is chosen, then step 4 in
  // place (issue #750).
  const currentStep = wizardStep(gateState)
  const showGate = showNoCheckoutGate(gateState)

  const reachable = reachableSteps({
    currentStep,
    canContinue,
    completed:
      !!paymentData ||
      terminal?.phase === "approved" ||
      webPayment?.phase === "paid" ||
      webPayment?.phase === "elsewhere",
    busy:
      submitting ||
      // Until it is decided, a step back could end in paying twice. When
      // nobody answers, the server asks Wallee again before it charges.
      (!!webPayment &&
        webPayment.phase !== "failed" &&
        webPayment.phase !== "unreachable") ||
      terminal?.phase === "processing" ||
      terminal?.phase === "checking",
  })
  const selectStep = async (step: number) => {
    const to = STEP_PATHS[step]
    if (currentStep === null || !to || !reachable[step]) return
    if (step > currentStep) {
      if (to !== "/checkin") goForward(to)
      return
    }
    // Leaving Bezahlen is its "Zurück" (CHK-21): a terminal still waiting
    // for a card is stopped before anything else happens.
    if (currentStep === 3) {
      if (terminal) await abortTerminalPayment()
      if (webPayment) clearWebPayment()
      setPaymentChoice(null)
    }
    if (!pathname.startsWith(to)) {
      await navigate({ to, search: kiosk ? { kiosk: "" } : {} })
    }
  }

  // "Von vorne beginnen" is a menu entry, but its confirm dialog lives here
  // so it survives the menu closing (and answers the kiosk chrome).
  const [confirmStartOver, setConfirmStartOver] = useState(false)
  const openStartOverConfirm = useCallback(() => setConfirmStartOver(true), [])
  const startOverEntry = useStartOverMenuEntry(openStartOverConfirm)

  return (
    <div className="min-h-screen flex flex-col items-center bg-background">
      <AppHeader
        width="centered"
        menu={
          accountMenu && !startScreen ? (
            accountMenu
          ) : (
            // Anonymous: "Anleitung", "Problem melden", plus "Von vorne
            // beginnen" while a visit is open (not under the kiosk bridge —
            // its chrome has "Neuer Checkout").
            <AppMenu
              helpItems={[HELP_MENU_ENTRY]}
              trailingItems={startOverEntry ? [startOverEntry] : []}
            />
          )
        }
      />
      <StartOverConfirm
        open={confirmStartOver}
        onOpenChange={setConfirmStartOver}
      />
      {showGate ? (
        // Intentionally blank below the header — only the modal dialog
        // is meaningful when there's no checkout to act on.
        <NoCheckoutGate />
      ) : (
        <div
          className={cn(
            "flex w-full flex-1 flex-col items-center",
            greetingPhase === "visit" && WALL_RIDER_CLASS,
          )}
        >
          <div className="w-full max-w-[1000px] px-4 sm:px-6 py-6 flex-1 flex flex-col">
            <LegacyRedirectBanner
              from={from}
              // Drop only `from`: the tag tap and kiosk flag stay in the URL.
              onDismiss={() =>
                void navigate({
                  search: (prev) => ({ ...prev, from: undefined }),
                  replace: true,
                })
              }
            />
            <h1 className="text-[26px] sm:text-[37px] font-bold tracking-[-0.01em] mb-6">
              Self-Checkout
            </h1>
            {currentStep != null && (
              <CheckoutProgress
                currentStep={currentStep}
                reachable={reachable}
                onSelect={(step) => void selectStep(step)}
              />
            )}
            <StaleCheckoutBanner />
            <Outlet />
          </div>
        </div>
      )}
    </div>
  )
}
