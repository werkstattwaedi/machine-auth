// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute, Link, useLocation } from "@tanstack/react-router"
import { where } from "firebase/firestore"
import {
  AlertTriangle,
  BadgeCheck,
  GraduationCap,
  ReceiptText,
  Plus,
  ShoppingCart,
  User,
} from "lucide-react"
import {
  AuthenticatedLayout,
  type AuthenticatedLayoutNavItem,
} from "@modules/components/authenticated-layout"
import type { AppMenuEntry } from "@modules/components/app-header/app-menu"
import { useAuth } from "@modules/lib/auth"
import { useCollection } from "@modules/lib/firestore"
import {
  checkoutsCollection,
  userRef,
} from "@modules/lib/firestore-helpers"
import { useDb } from "@modules/lib/firebase-context"
import { isCheckoutStale } from "@modules/lib/session-day"
import { useBridge } from "@modules/lib/use-bridge"
import { cn } from "@modules/lib/utils"
import { PaymentElsewhere } from "@/components/checkout/payment-elsewhere"
import { runStartOver } from "@/components/checkout/start-over"
import { HELP_MENU_ENTRY } from "@/lib/help-links"

export const Route = createFileRoute("/_authenticated")({
  component: CheckoutAuthenticatedLayout,
})

const navItems: AuthenticatedLayoutNavItem[] = [
  { to: "/account/bills", label: "Rechnungen", icon: ReceiptText },
  { to: "/account/membership", label: "Mitgliedschaft", icon: BadgeCheck },
  { to: "/account/profile", label: "Profil", icon: User },
]

// The desktop header menu matches the wizard's account menu (#729): the
// profile leads because it names the person shown in the header.
const menuItems: AppMenuEntry[] = [
  { to: "/account/profile", label: "Profil", icon: User },
  { to: "/account/bills", label: "Rechnungen", icon: ReceiptText },
  { to: "/account/membership", label: "Mitgliedschaft", icon: BadgeCheck },
]

// Course leaders (#842, CRS-1) get «Kursleitung» below a divider.
const courseLeaderItem: AuthenticatedLayoutNavItem = {
  to: "/account/courses",
  label: "Kursleitung",
  icon: GraduationCap,
  separatorBefore: true,
}

function CheckoutAuthenticatedLayout() {
  const bridge = useBridge()
  const { signOut, userDoc, user, loading, sessionKind } = useAuth()
  const returnedFromPayment = useLocation({
    select: (l) => l.pathname === "/account/bills" && "paid" in l.search,
  })
  // Back from Wallee's page in a browser nobody is signed in to (ADR-0056):
  // say so, instead of the sign-in page out of nowhere.
  if (returnedFromPayment && !loading && (!user || sessionKind === "anonymous")) {
    return <PaymentReturnSignedOut />
  }
  const items = userDoc?.edooboxLeaderId ? [...navItems, courseLeaderItem] : navItems
  return (
    <AuthenticatedLayout
      navItems={items}
      gate={{ kind: "member", completeProfilePath: "/account/complete-profile" }}
      headerAction={<VisitCta />}
      menuItems={menuItems}
      helpItems={[HELP_MENU_ENTRY]}
      signOutRedirect="/checkin"
      // Inside the Electron kiosk (ADR-0041) the member area is reached by an
      // OTP-elevated session; leaving it must be the same strong wipe as the
      // chrome's "Neuer Checkout". The way back to the checkout is the
      // VisitCta, which keeps the kiosk flag.
      kiosk={
        bridge.available
          ? {
              onSignOut: () =>
                void runStartOver({
                  signOut,
                  bridgeAvailable: true,
                  resetSession: bridge.resetSession,
                  reload: (target) => window.location.replace(target),
                  kiosk: true,
                }),
            }
          : undefined
      }
    />
  )
}

function PaymentReturnSignedOut() {
  return (
    <div className="min-h-screen bg-background flex flex-col gap-8 px-4 sm:px-6 py-10 max-w-[680px] mx-auto">
      <img
        src="/logo_oww.png"
        alt="Offene Werkstatt Wädenswil"
        className="h-12 self-start"
      />
      <PaymentElsewhere>
        <Link
          to="/login"
          search={{ redirect: "/account/bills" }}
          className="self-start inline-flex items-center rounded-[4px] bg-cog-teal px-5 h-12 text-sm font-bold text-white hover:bg-cog-teal-dark transition-colors"
        >
          Hier anmelden
        </Link>
      </PaymentElsewhere>
    </div>
  )
}

/**
 * State-aware sidebar CTA — sits above the account-nav items (in the
 * sidebar on desktop, at the top of the menu sheet on mobile).
 *
 *   no open checkout                  → "Neuer Besuch starten" (teal)
 *   open checkout from today          → "Mein Besuch"          (teal)
 *   open checkout from previous day   → "Offener Besuch …"     (red/orange)
 *
 * All variants navigate to `/`; the root dispatcher routes to the right
 * wizard step.
 */
function VisitCta() {
  const db = useDb()
  const bridge = useBridge()
  const { userDoc } = useAuth()
  const ref = userDoc ? userRef(db, userDoc.id) : null
  const { data: openCheckouts } = useCollection(
    ref ? checkoutsCollection(db) : null,
    ...(ref
      ? [where("userId", "==", ref), where("status", "==", "open")]
      : []),
  )
  const openCheckout = openCheckouts[0] ?? null
  const created = (openCheckout?.created as { toDate(): Date } | undefined)
    ?.toDate()
  const stale = created ? isCheckoutStale(created) : false

  let label = "Neuer Besuch starten"
  let Icon: typeof Plus = Plus
  if (openCheckout && stale) {
    label = "Offener Besuch abschliessen"
    Icon = AlertTriangle
  } else if (openCheckout) {
    label = "Mein Besuch"
    Icon = ShoppingCart
  }

  return (
    <Link
      to="/"
      // Keep the kiosk flag so the dispatcher lands on /checkin?kiosk.
      search={bridge.available ? { kiosk: "" } : {}}
      className={cn(
        "flex w-full items-center justify-center gap-2 rounded-[3px] px-3 py-2 text-sm font-bold transition-colors",
        stale
          ? "bg-[#cc2a24] text-white hover:bg-[#a82420]"
          : "bg-cog-teal text-white hover:bg-cog-teal-dark",
      )}
    >
      <Icon className="h-4 w-4" />
      {label}
    </Link>
  )
}
