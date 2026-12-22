// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react"
import {
  createFileRoute,
  useLocation,
  useNavigate,
  useSearch,
} from "@tanstack/react-router"
import { QrCode } from "lucide-react"
import { toast } from "sonner"
import { isWallUp } from "@modules/components/greeting/greeting-wall"
import { StepCheckin } from "@/components/checkout/step-checkin"
import { useWizardContext } from "@/components/checkout/wizard-context"
import { useKioskGreeting } from "@/components/checkout/kiosk-greeting-context"
import {
  CANCELLED_MESSAGE,
  STARTED_TOAST_ID,
  startedMessage,
  triedMessage,
} from "@/components/checkout/start-screen-messages"
import { useStartVisit } from "@/components/checkout/use-start-visit"
import {
  CancelVisitDialog,
  type VisitToCancel,
} from "@/components/checkout/cancel-visit-dialog"
import { cancelBlockedReason } from "@/components/checkout/cancel-visit"
import { isStartedVisit } from "@/components/checkout/visit-state"
import "@/components/checkout/checkout-history-state"

export const Route = createFileRoute("/_wizard/checkin")({
  component: CheckinRoute,
})

/** How long the start screen says what became of the last visit. */
const START_SCREEN_TOAST_MS = 6_000

function CheckinRoute() {
  const navigate = useNavigate()
  const ctx = useWizardContext()
  const search = useSearch({ from: "/_wizard" })
  const rescan = search.rescan === "1"

  const showErrors = useLocation({
    select: (l) => l.state.rosterIncomplete === true,
  })

  const { phase, startScreen, badgeField, personCard } = useKioskGreeting()

  const latestPicc = useRef(ctx.picc)
  useEffect(() => {
    latestPicc.current = ctx.picc
  })

  // ── What the start screen says after a reset ──────────────────────────
  // The reset wipes storage, so it rides through the reload in the address.
  // Said once, then stripped, so that a later reload doesn't repeat it. A
  // second badge's greeting says it itself (KioskGreeting): wait for that.
  const settled = phase === "idle" || phase === "card"
  const { started, cancelled, tried } = search
  useEffect(() => {
    if (!settled) return
    const message = started
      ? startedMessage(started)
      : cancelled !== undefined
        ? CANCELLED_MESSAGE
        : tried
          ? triedMessage(tried)
          : null
    if (message === null) return
    toast.success(message, {
      // A fixed id dedupes StrictMode's double effect run.
      id: started ? STARTED_TOAST_ID : "kiosk-farewell",
      duration: START_SCREEN_TOAST_MS,
    })
    // From the address as it is by then: the next tap may already be in it.
    void navigate({
      to: ".",
      search: (now) => ({
        ...now,
        started: undefined,
        cancelled: undefined,
        tried: undefined,
      }),
      replace: true,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled, started, cancelled, tried])

  // ── Cancelling the running visit (CHK-57) ─────────────────────────────
  const [cancelTarget, setCancelTarget] = useState<VisitToCancel | null>(null)
  const [cancelOpen, setCancelOpen] = useState(false)
  const openCancelDialog = () => {
    if (!ctx.openCheckout || !ctx.checkoutId) return
    const created = ctx.openCheckout.created as
      | { toDate(): Date }
      | null
      | undefined
    setCancelTarget({
      checkoutId: ctx.checkoutId,
      openedAt: created?.toDate() ?? null,
    })
    setCancelOpen(true)
  }

  const visitStarted = isStartedVisit(ctx.openCheckout)
  const { start, firstName } = useStartVisit({
    active: !isWallUp(phase),
    unstarted:
      settled &&
      ctx.kiosk &&
      !ctx.isAnonymous &&
      !ctx.openCheckoutLoading &&
      !visitStarted,
  })

  // Kiosk primary action: check in (create the checkout) WITHOUT navigating
  // to /visit — the visitor is done at the terminal — then free the kiosk.
  // The start screen confirms it with a toast.
  //
  // Issue #467: only offer "Besuch starten" when the kiosk visitor is
  // already identified (tag-tap or signed in). For a truly anonymous kiosk
  // guest the checkout is bound to a throwaway anon session that they can't
  // return to, so "starting a visit" they'd immediately lose is pointless —
  // they keep the plain "Weiter" flow instead.
  const onStartVisit =
    ctx.kiosk && !ctx.isAnonymous
      ? async () => {
          if ((await start()) !== "started") return
          await ctx.startOver({ startedHint: firstName })
        }
      : undefined

  return (
    <>
      {rescan && (
        <div className="mb-6 flex items-start gap-3 rounded-md border border-cog-teal/40 bg-cog-teal/5 px-4 py-3">
          <QrCode className="h-5 w-5 mt-0.5 shrink-0 text-cog-teal-dark" aria-hidden />
          <p className="text-sm text-foreground">
            Bitte zuerst einchecken — danach den QR-Code nochmals scannen,
            um das Material hinzuzufügen.
          </p>
        </div>
      )}
      <StepCheckin
        persons={ctx.persons}
        personsDispatch={ctx.editPersons}
        onPersonDone={
          visitStarted && !ctx.isAnonymous
            ? () => void ctx.saveCompanions()
            : undefined
        }
        isAnonymous={ctx.isAnonymous}
        kiosk={ctx.kiosk}
        isAccountLoggedIn={ctx.isAccountLoggedIn}
        signedInUserId={ctx.identifiedUserDoc?.id ?? null}
        // The identified principal (account OR tag-tap badge user) owns the
        // checkout and always stays on the roster.
        ownerUserId={ctx.identifiedUserRef?.id ?? null}
        isMember={ctx.isMember}
        ownerUsageGroups={ctx.ownerUsageGroups}
        config={ctx.pricingConfig}
        feePersons={ctx.feePersons}
        savedPersons={ctx.savedPersons}
        onDeleteSavedPerson={ctx.deleteSavedPerson}
        // Issue #465: a started visit flips the kiosk footer primary from
        // "Besuch starten" to "Material erfassen". A purchase-only
        // checkout keeps "Besuch starten".
        visitStarted={visitStarted}
        visitLoading={ctx.openCheckoutLoading || ctx.cancelling}
        visitOpen={!!ctx.openCheckout}
        recorded={ctx.itemsLoading ? null : ctx.items.length > 0}
        cancelBlockedReason={cancelBlockedReason(ctx.items, {
          membershipId: ctx.membershipCatalogId,
          badgeId: ctx.badgeCatalogId,
        })}
        // A guest has "Von vorne beginnen" instead.
        onCancelVisit={ctx.isAnonymous ? undefined : openCancelDialog}
        startScreen={startScreen}
        showErrors={showErrors}
        badgeFieldRef={badgeField}
        personCardRef={personCard}
        // Kiosk: badge-tap progress/errors render inside the NFC affordance
        // box on this page (TagAuthOverlay stays home for browser tag taps).
        tagAuthLoading={ctx.tagAuthLoading}
        tagAuthError={ctx.tagAuthError}
        picc={ctx.picc}
        onAdvance={async (to = "/visit") => {
          // Issue #151: eager anonymous sign-in so /visit can write items.
          if (ctx.isAnonymous) {
            await ctx.signInAnonymouslyIfNeeded()
            // A badge tapped meanwhile: the page is that person's.
            if (latestPicc.current !== ctx.picc) return
          }
          // Issue #605: keep ticked companions first so the persisted lines
          // link to them; never blocks the advance.
          const persons = await ctx.saveCompanions()
          try {
            // Issue #246: persist the person roster onto the open checkout doc.
            await ctx.persistPersons({ persons })
          } catch {
            // persistPersons already toasted (ADR-0025) and re-threw; stay on
            // /checkin so the user can retry instead of bouncing to the
            // no-checkout gate on /visit.
            return
          }
          navigate({
            to,
            search: ctx.kiosk ? { kiosk: "" } : {},
          })
        }}
        onStartVisit={onStartVisit}
      />
      <CancelVisitDialog
        open={cancelOpen}
        visit={cancelTarget}
        onClose={() => setCancelOpen(false)}
        onBusyChange={ctx.setCancelling}
      />
    </>
  )
}
