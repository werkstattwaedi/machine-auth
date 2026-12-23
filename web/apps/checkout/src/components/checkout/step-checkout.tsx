// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState, useMemo, useCallback, useEffect, useRef } from "react"
import { formatCHF } from "@modules/lib/format"
import {
  USAGE_TYPE_LABELS,
  USAGE_DISCOUNT_LABELS,
  USER_TYPE_LABELS,
  machineUsageBlocked,
  standardFee,
  usageDeclaration,
  usageDiscount,
} from "@modules/lib/pricing"
import { type PricingConfig } from "@modules/lib/workshop-config"
import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Coins,
  Heart,
  Info,
  Package,
  Wrench,
} from "lucide-react"
import { cn } from "@modules/lib/utils"
import { AddressFields } from "@modules/components/profile-form"
import {
  validateAddress,
  isAddressComplete,
  type AddressValue,
  type AddressErrors,
} from "@modules/lib/address"
import type { CheckoutPerson } from "./use-checkout-state"
import { WAIVED_TODAY_LABEL, type PricedPerson } from "./same-day-waiver"
import type { CheckoutItemLocal } from "@/components/usage/inline-rows"
import {
  PositionTable,
  rowFromItem,
  type PositionRow,
} from "@/components/usage/position-table"
import type { UsageType } from "@modules/lib/pricing"
import type { PricingModel } from "@modules/lib/workshop-config"
import { toastsAboveFooter } from "@modules/lib/toast-clearance"
import {
  partitionMembership,
  partitionBadge,
  isMachineItem,
  materialSectionLabels,
  personEntryFee,
  rawSections,
  type SummaryPerson,
} from "@oww/shared"

import { BadgeCheck, Nfc } from "lucide-react"
import {
  Fold,
  FOOTER_BUTTON,
  PaymentFooterButtons,
  PaymentFrame,
  PaymentStep,
} from "./payment-options"
import { firstOfNextMonth, type PaymentChoice } from "./payment-methods"
import { useIsPhone } from "./use-is-phone"
import type { TerminalPaymentState } from "./use-terminal-payment"
import type { PaymentMethod } from "@oww/shared"

/**
 * Compute up to 4 sensible round-up total targets for the current base.
 *
 * Goal: every suggestion should *feel* like a round number for its
 * magnitude — small bases think in 0.5/1 CHF steps, mid bases in
 * 2/5/10 CHF steps, larger bases in 50/100/500 CHF steps. We avoid
 * "greedy" suggestions by capping the bump at `max(5, base * 10%)`,
 * and avoid arbitrary-looking suggestions (e.g. `195 → 196`) by
 * dropping any candidate that's already swallowed by a much-rounder
 * candidate just slightly above it.
 *
 * Algorithm:
 *   1. Generate candidates by rounding `base` up to each multiple of
 *      a "divisor ladder" `[0.5, 1, 2, 5, 10, 20, 50, 100, ...]`.
 *   2. Keep only candidates within the bump cap.
 *   3. For each unique candidate, remember the *largest* divisor that
 *      produced it (that's its "natural roundness").
 *   4. Dominance filter — drop candidate `c` if a higher candidate `c2`
 *      with a divisor `≥ 4×` larger is within a small gap of it. This
 *      kills the awkward `[196, 200]` style suggestions.
 *   5. Monotonicity filter — when sorted ascending, never go *backwards*
 *      in roundness. E.g. for base ≈ 247 we'd otherwise see `[250, 260]`
 *      where 260 (d=20) is less round than 250 (d=50); the rule drops
 *      260.
 *   6. Return up to 4 entries, ascending. The smallest is the default
 *      (auto-selected when the "Aufrunden" checkbox is on).
 */
export function roundUpOptions(base: number): number[] {
  if (base <= 0) return []
  // If the base is already a whole franc, no round-up is necessary —
  // hide the suggestion row entirely (the Spende input remains for
  // free-form tipping).
  if (base % 1 === 0) return []
  // Cap how much we're willing to suggest as a bump. At low bases the
  // 5 CHF floor lets us suggest natural targets like `0.30 → 5`. At
  // high bases the 10% rule keeps us from being greedy.
  const bumpCap = Math.max(5, base * 0.1)
  // "Much rounder, slightly higher" tolerance for the dominance filter.
  const dominanceGap = Math.max(0.5, base * 0.05)
  // The literal next whole franc — the user's "Auf nächsten Franken
  // aufrunden" intent must always be reachable when it's plausible
  // (i.e., not aggressively dropped by the dominance filter just
  // because some rounder neighbour exists a few francs above).
  const nextWholeFranc = Math.ceil(base)
  // Divisors grow geometrically (×2, ×2.5 alternating) and cover the
  // range up to a few thousand francs — enough headroom for any realistic
  // workshop bill.
  const divisors = [
    0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000,
  ]

  // Build (candidate → largest-divisor-that-produces-it).
  const candidates = new Map<number, number>()
  for (const d of divisors) {
    // Use a small epsilon so a base already at a multiple of `d` rounds
    // to the *next* multiple, not itself.
    const raw = Math.ceil((base + 1e-9) / d) * d
    // Floating-point cleanup: snap to 2 decimal places (Swiss centimes).
    const target = Math.round(raw * 100) / 100
    const bump = target - base
    if (bump <= 0 || bump > bumpCap + 1e-9) continue
    const existing = candidates.get(target)
    if (existing === undefined || d > existing) candidates.set(target, d)
  }

  const sorted = Array.from(candidates.entries()).sort(
    ([a], [b]) => a - b,
  )

  // Step 4 — dominance filter. Drop `c` if a higher candidate `c2` with
  // a 4×-larger divisor sits within `dominanceGap`. EXCEPTION: when `c`
  // is the literal next whole franc (`nextWholeFranc`) it's only dropped
  // if `c2` is *closely adjacent* (≤ 1 + ε CHF away). This preserves the
  // user's intuitive "next franc" option for bases like 66.32 — where 67
  // would otherwise be suppressed by 70 — while still killing the
  // `[199, 200]`-style awkward adjacent pairs that motivated #233.
  const afterDominance: [number, number][] = sorted.filter(([c, dc]) =>
    !sorted.some(
      ([c2, d2]) => {
        if (c2 <= c || c2 - c > dominanceGap + 1e-9) return false
        if (d2 < dc * 4) return false
        if (c === nextWholeFranc) {
          // Only drop the literal next franc when its rounder neighbour
          // is right next door (≤ 1 CHF away).
          return c2 - c <= 1 + 1e-9
        }
        return true
      },
    ),
  )

  // Step 5 — monotonicity filter: walk ascending, drop any entry whose
  // divisor is smaller than the running max.
  let maxDivisorSeen = 0
  const kept: number[] = []
  for (const [c, d] of afterDominance) {
    if (d < maxDivisorSeen) continue
    if (d > maxDivisorSeen) maxDivisorSeen = d
    kept.push(c)
  }

  return kept.slice(0, 4)
}

/** Label for a round-up target. The smallest entry (the "natural next
 *  step") reads "nächsten Franken" / "nächsten halben Franken" so the
 *  sentence "Auf X aufrunden" stays human-friendly — but only when the
 *  bump from `base` actually fits that description (≤ 1 CHF / ≤ 0.5
 *  CHF). When the dominance filter has dropped the literal next franc
 *  and the smallest remaining target is several francs higher, we fall
 *  through to the explicit "X Franken" form instead of misleading the
 *  user (regression for #249). Non-smallest entries name the target
 *  value explicitly; half-franc values are formatted with two decimal
 *  places so e.g. `12.50` doesn't print as `13 Franken`. */
export function roundUpOptionLabel(
  target: number,
  base: number,
  isNextStep: boolean,
): string {
  const delta = target - base
  if (isNextStep) {
    // Half-franc step only happens for tiny totals or .50-base totals.
    if (target % 1 !== 0 && delta <= 0.5 + 1e-9) {
      return "nächsten halben Franken"
    }
    if (target % 1 === 0 && delta <= 1 + 1e-9) {
      return "nächsten Franken"
    }
    // Bump too large to honestly call "next franc" — fall through to
    // the explicit form below.
  }
  if (target % 1 !== 0) return `${target.toFixed(2)} Franken`
  return `${target.toFixed(0)} Franken`
}

interface StepCheckoutProps {
  /**
   * The roster, with `entryFeeWaivedToday` previewed for anyone already on
   * a visit of the account opened the same business day (ADR-0050).
   */
  persons: PricedPerson[]
  /**
   * How the payer's e-mail address may be shown here — masked in a kiosk
   * badge session without a code (ACC-10, #668). Defaults to in full.
   */
  shownEmail?: (email: string) => string
  /**
   * The visit's usage type, derived from the persons' own (issue #605). It
   * decides machine time and material; each person's usage fee follows
   * their own type.
   */
  visitUsageType: UsageType
  /**
   * User-doc id of the identified principal: their line reads in du-form
   * in the confirmation box; null for a guest check-in.
   */
  ownerUserId?: string | null
  tip: number
  setTip: (n: number) => void
  /**
   * The payment methods this person is offered, one per footer slot in
   * screen order (`paymentSlots`, #833). A CHF 0 total offers the single
   * "free" action instead.
   */
  paymentMethods: PaymentMethod[]
  /** The method chosen on step 3; non-null shows step 4 in place. */
  paymentChoice: PaymentChoice | null
  onPaymentChoiceChange: (choice: PaymentChoice | null) => void
  /**
   * Closes the checkout, committing the choice (issue #750). Called
   * synchronously from the commit click, so a caller may open a window
   * before its first await (the TWINT paylink).
   */
  onCommit: (choice: PaymentChoice) => Promise<void>
  /** Leaves step 3 for the visit page. */
  onBack: () => void
  /**
   * The payment terminal (ADR-0051): choosing it arms it at once
   * (`onStartTerminal`); `onAbortTerminal` stops it if it still waits and
   * forgets the attempt.
   */
  terminal?: TerminalPaymentState | null
  onStartTerminal?: () => void
  onAbortTerminal?: () => Promise<void>
  /** Leaves for Wallee's payment page (ADR-0056). */
  onStartOnline?: () => void
  /** On the way there: nothing else can be chosen meanwhile. */
  startingOnline?: boolean
  /** The visit is loaded: paying online charges at once what is shown. */
  onlineReady?: boolean
  submitting: boolean
  /** Inline alert after a failed submit (ADR-0025). */
  submitError?: string | null
  items: CheckoutItemLocal[]
  config: PricingConfig | null
  /** Vereinsmitgliedschaft catalog id (issue #262/#263); null when unset. */
  membershipCatalogId?: string | null
  /** NFC-Badge catalog id (self-service purchase); null when unset. */
  badgeCatalogId?: string | null
  /**
   * Update the primary person's billing fields — used by the mandatory
   * address sub-form shown in the membership line item (the club's member
   * roster needs a postal address). The captured address is persisted to the
   * member's user doc on submit.
   */
  onPrimaryBillingChange?: (updates: Partial<CheckoutPerson>) => void
  /**
   * Section ids (`"nutzung"`, `"maschinen"`, `"material"`, …) that start
   * expanded. The wizard opens Nutzungsgebühren when any person has a
   * discounted usage type (CHK-31), so what is confirmed is in view.
   */
  initialOpenSections?: readonly string[]
  /**
   * The identified user's profile `billingAddress`, if any. Used to pre-fill
   * the membership address when the primary person carries no billing fields —
   * e.g. a server-created checkout (purchaseMembership) whose rehydrated
   * persons have no address even though the profile does.
   */
  profileBillingAddress?: {
    company?: string
    street?: string
    zip?: string
    city?: string
  } | null
}

export interface CheckoutCosts {
  /** RAW (pre-discount) standard entry fees, summed across persons. */
  personFees: number
  /** RAW machine usage cost (nfc items). */
  machineCost: number
  /** RAW material cost (non-nfc items, excluding the membership SKU). */
  materialCost: number
  /**
   * RAW Vereinsmitgliedschaft cost (issue #262/#263), split out of
   * {@link materialCost} so the summary can render a dedicated section.
   * Never discounted — the only material-waiving usage type (`intern`) is
   * guarded against coexisting with a membership purchase.
   */
  membershipCost: number
  /**
   * RAW self-service badge cost, split out of {@link materialCost} like the
   * membership. Never discounted in practice: the only material-waiving
   * usage type (`intern`) is guarded against paid badges server-side, and a
   * gratis badge is 0 either way.
   */
  badgeCost: number
  /** NET (billed) entry fees after the usage-type discount. */
  personFeesNet: number
  /** NET (billed) machine cost after the usage-type discount. */
  machineCostNet: number
  /** NET (billed) material cost after the usage-type discount. */
  materialCostNet: number
}

/**
 * Compute the displayed cost breakdown for the receipt step. Mirrors the
 * server-side authoritative {@link recomputeSummary} contract (issue #284):
 * each section has a RAW (standard) amount and a NET amount after the
 * usage-type discount multiplier (`USAGE_TYPE_DISCOUNTS`). e.g. a
 * Freiwilligengruppe (`volunteering`) sees its raw entry + machine fees,
 * but pays 0 for them; `intern` waives material too. Tip stays honoured.
 * The wizard's `handleSubmit` and `StepCheckout` both flow through this
 * helper so the displayed total always matches what the server bills.
 */
export function computeCheckoutCosts({
  persons,
  usageType,
  items,
  config,
  membershipCatalogId,
  badgeCatalogId,
}: {
  /** Each with their own usage type (issue #605); absent = `usageType`. */
  persons: SummaryPerson[]
  /** The visit's usage type (`deriveVisitUsageType`): machines and material. */
  usageType: UsageType
  items: {
    origin: string
    type?: string | null
    totalPrice: number
    catalogId?: string | null
  }[]
  config: PricingConfig | null
  /**
   * Vereinsmitgliedschaft catalog id (issue #262/#263). When set, membership
   * items are broken out of {@link materialCost} into {@link membershipCost}
   * so the summary can render a dedicated section. The persisted server-side
   * `summary.materialCost` keeps membership bundled in (see
   * `recomputeSummary`); the submit total is unaffected because it sums all
   * four buckets.
   */
  membershipCatalogId?: string | null
  /** NFC-Badge catalog id; badge items are broken out like membership. */
  badgeCatalogId?: string | null
}): CheckoutCosts {
  // No `intern` early-return: the usage-type discount multipliers
  // (issue #284) zero out entry + machine + material for `intern` via the
  // *Net fields, while the RAW fields stay populated so the receipt can show
  // each waived amount with a per-section discount line.
  const discount = usageDiscount(usageType)
  const nonMachine = items.filter((i) => !isMachineItem(i))
  const { membershipItems, otherItems: nonMembership } = partitionMembership(
    nonMachine,
    { membershipCatalogId },
  )
  const { badgeItems, otherItems } = partitionBadge(nonMembership, {
    badgeCatalogId,
  })
  // Section arithmetic is shared with the server's recomputeSummary and the
  // admin correction editor (@oww/shared, ADR-0042); membership + badge are
  // split out beforehand so only the display buckets differ.
  const standardEntryFee = (userType: string) =>
    standardFee(userType as Parameters<typeof standardFee>[0], config) ?? 0
  const raw = rawSections({
    persons,
    items: [...items.filter((i) => isMachineItem(i)), ...otherItems],
    standardEntryFee,
  })
  const membershipCost = membershipItems.reduce((s, i) => s + i.totalPrice, 0)
  const badgeCost = badgeItems.reduce((s, i) => s + i.totalPrice, 0)
  return {
    personFees: raw.entryFees,
    machineCost: raw.machineCost,
    materialCost: raw.materialCost,
    membershipCost,
    badgeCost,
    // Each person's fee after their own type's discount (issue #605).
    personFeesNet: persons.reduce(
      (sum, p) => sum + personEntryFee(p, usageType, standardEntryFee),
      0,
    ),
    machineCostNet: raw.machineCost * discount.machine,
    materialCostNet: raw.materialCost * discount.material,
  }
}

/**
 * Machine items used to be time-priced only, so the summary once rendered
 * every one of them as "N Min · x.xx/h". Per-piece machine services (e.g.
 * "Sandstrahlen Metall", `pricingModel: "count"`) broke that assumption
 * (issue #653). Legacy NFC rows predate the `pricingModel` stamp, so an
 * absent model still means hours.
 */
export function machinePricingModel(item: CheckoutItemLocal): PricingModel {
  return item.pricingModel ?? "time"
}

/**
 * Summary of a lone badge line. The catalog item is usually just called
 * "Badge", which would repeat the section title ("Badge · Badge"), so the
 * quantity stands in for it then.
 */
export function badgeSummary(item: CheckoutItemLocal): string {
  const description = item.description?.trim()
  if (description && description !== "Badge") return description
  return `${item.quantity} Stk.`
}

/**
 * Minutes accumulated across the time-priced machine items only — a
 * per-piece machine service has no duration to contribute.
 */
export function timedMachineMinutes(items: CheckoutItemLocal[]): number {
  return items
    .filter((i) => machinePricingModel(i) === "time")
    .reduce((m, i) => m + Math.round(i.quantity * 60), 0)
}

/**
 * Summary row for the Maschinen-/Werkzeugnutzung section: the same
 * per-pricing-model Menge/Kosten formatting the cart uses, with the
 * time fallback above.
 */
export function machineRowFromItem(item: CheckoutItemLocal): PositionRow {
  return rowFromItem({ ...item, pricingModel: machinePricingModel(item) })
}

export function StepCheckout({
  persons,
  shownEmail = (email) => email,
  visitUsageType: usageType,
  ownerUserId = null,
  tip,
  setTip,
  paymentMethods,
  paymentChoice,
  onPaymentChoiceChange,
  onCommit,
  onBack,
  terminal = null,
  onStartTerminal,
  onAbortTerminal,
  onStartOnline,
  startingOnline = false,
  onlineReady = true,
  submitting,
  submitError,
  items,
  config,
  membershipCatalogId,
  badgeCatalogId,
  onPrimaryBillingChange,
  profileBillingAddress,
  initialOpenSections,
}: StepCheckoutProps) {
  // Display NET (billed) section amounts — what the customer actually pays
  // after the usage-type discount (issue #284). `membershipCost` renders the
  // never-discounted Vereinsmitgliedschaft section (issue #262/#263);
  // `badgeCost` the self-service badge section.
  const {
    membershipCost,
    badgeCost,
    personFeesNet,
    machineCostNet,
    materialCostNet,
  } = computeCheckoutCosts({
    persons,
    usageType,
    items,
    config,
    membershipCatalogId,
    badgeCatalogId,
  })
  const discount = usageDiscount(usageType)
  const discountLabel = USAGE_DISCOUNT_LABELS[usageType]
  // Machine usage = NFC-tracked or manually-entered hours (issue #105).
  const nfcItems = useMemo(() => items.filter((i) => isMachineItem(i)), [items])
  // CHK-8: machine time with everyone on Begleitung can't be billed — the
  // visit's type would waive it. Fixed on the check-in, so no payment here.
  const machinesBlocked = machineUsageBlocked(persons, nfcItems.length > 0)
  // CHK-30: one sentence per person with a discounted type, du-form for the
  // identified person, by first name for everyone else.
  const declarations = persons
    .map((p) =>
      usageDeclaration(p.usageType, {
        firstName: p.firstName,
        isSelf: !!ownerUserId && p.userId === ownerUserId,
      }),
    )
    .filter((d): d is string => d !== null)
  // Issue #262/#263: split the non-machine items into the Vereinsmitgliedschaft
  // bucket and everything else, so membership renders as its own first-position
  // section instead of being lumped under Materialbezug.
  const { membershipItems, otherItems: nonMembershipItems } = useMemo(
    () =>
      partitionMembership(
        items.filter((i) => !isMachineItem(i)),
        { membershipCatalogId },
      ),
    [items, membershipCatalogId],
  )
  // Self-service badges get the same dedicated-section treatment.
  const { badgeItems, otherItems: materialItems } = useMemo(
    () => partitionBadge(nonMembershipItems, { badgeCatalogId }),
    [nonMembershipItems, badgeCatalogId],
  )
  // Material and services (Brennen, issue #685) share this bucket; name it
  // after what it actually holds.
  const materialLabels = materialSectionLabels(materialItems)
  // Membership-only checkout: the visitor bought just a membership (no entry
  // fee, no machine, no material). Hide the three regular buckets so the
  // summary shows a single, unambiguous Vereinsmitgliedschaft section
  // (issue #262). A mixed cart still shows everything.
  // Gate on the NET entry fee (issue #284): `personFees` is now the RAW
  // standard fee, so a waived usage type (e.g. materialbezug) still has a
  // non-zero raw fee. `personFeesNet === 0` is what "no entry fee billed"
  // means under the discount model.
  const nonWorkshopOnly =
    (membershipItems.length > 0 || badgeItems.length > 0) &&
    materialItems.length === 0 &&
    nfcItems.length === 0 &&
    personFeesNet === 0
  // NET section amounts + the (never-discounted) membership + badge fees.
  // Both are added at full price: the receipt renders them at full price and
  // the only material-waiving usage type (`intern`) can't carry either.
  const subtotal =
    personFeesNet + machineCostNet + materialCostNet + membershipCost + badgeCost

  // Tip is split: manual entry + optional round-up to a chosen target.
  // Coming back to this page starts from the donation as it was (from Wallee's
  // page or from another step), whichever of the two it came from.
  const [manualTip, setManualTip] = useState(tip)
  const [roundUpEnabled, setRoundUpEnabled] = useState(false)
  const [roundUpTarget, setRoundUpTarget] = useState<number | null>(null)

  const roundBase = subtotal + manualTip
  const roundOpts = useMemo(() => roundUpOptions(roundBase), [roundBase])

  // Auto-pick the smallest target when options first appear / the chosen
  // target is no longer offered (e.g. base just crossed a threshold).
  const activeTarget = roundUpTarget && roundOpts.includes(roundUpTarget)
    ? roundUpTarget
    : (roundOpts[0] ?? null)

  const effectiveRoundUp =
    roundUpEnabled && activeTarget != null
      ? Math.max(0, +(activeTarget - roundBase).toFixed(2))
      : 0
  const tipTotal = manualTip + effectiveRoundUp
  const total = subtotal + tipTotal

  const syncTip = useCallback(
    (manual: number, enabled: boolean, target: number | null) => {
      const base = subtotal + manual
      const round = enabled && target != null
        ? Math.max(0, +(target - base).toFixed(2))
        : 0
      setTip(Math.max(0, manual + round))
    },
    [subtotal, setTip],
  )

  const handleManualTipChange = (value: number) => {
    setManualTip(value)
    syncTip(value, roundUpEnabled, activeTarget)
  }
  const handleRoundUpToggle = (enabled: boolean) => {
    setRoundUpEnabled(enabled)
    syncTip(manualTip, enabled, activeTarget)
  }
  const handleRoundUpTarget = (target: number) => {
    setRoundUpTarget(target)
    // Picking a target also turns the round-up on — matches the user
    // intent of "I just chose this" without an extra checkbox click.
    setRoundUpEnabled(true)
    syncTip(manualTip, true, target)
  }

  // Keep the dispatched tip honest when the offered round-up set changes
  // out from under the user — e.g. switching usageType to "intern" zeroes
  // the billed subtotal, so the previously-selected 0.60 CHF round-up
  // would otherwise linger in global state (issue #236). The render path
  // already shows the correct tip via `effectiveRoundUp`; this effect
  // keeps the dispatched value in sync.
  //
  // Disable round-up entirely when no options remain (per Mike's "or
  // uncheck it"); re-pick the auto target when the previously-chosen one
  // dropped out of the offered set. The manual tip portion is preserved —
  // that was entered intentionally and should not be reset.
  useEffect(() => {
    if (roundOpts.length === 0) {
      if (roundUpEnabled) setRoundUpEnabled(false)
      if (tip !== manualTip) {
        setTip(Math.max(0, manualTip))
      }
      return
    }
    if (!roundUpEnabled) return
    const expected = +(manualTip + effectiveRoundUp).toFixed(2)
    if (Math.abs(tip - expected) > 0.001) {
      setTip(Math.max(0, expected))
    }
  }, [
    roundOpts,
    roundUpEnabled,
    manualTip,
    effectiveRoundUp,
    tip,
    setTip,
  ])

  const [openSections, setOpenSections] = useState<Set<string>>(
    () => new Set(initialOpenSections),
  )
  // The CHK-8 error lives in Maschinen; open it so the reason the payment
  // methods are disabled is in view.
  useEffect(() => {
    if (machinesBlocked) {
      setOpenSections((prev) =>
        prev.has("maschinen") ? prev : new Set(prev).add("maschinen"),
      )
    }
  }, [machinesBlocked])
  const toggle = (id: string) =>
    setOpenSections((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  // Membership invoice needs the buyer's postal address. Capture it inline in
  // the membership line item, bound to the primary person's billing fields
  // (prefilled from their user doc). Validation blocks choosing a payment.
  const hasMembership = membershipItems.length > 0
  const primary = persons[0]
  const requireCompany = primary?.userType === "firma"
  const primaryAddress: AddressValue = {
    company: primary?.billingCompany ?? "",
    street: primary?.billingStreet ?? "",
    zip: primary?.billingZip ?? "",
    city: primary?.billingCity ?? "",
  }
  const [membershipAddressErrors, setMembershipAddressErrors] =
    useState<AddressErrors>({})

  // One-shot init when a membership appears: pre-fill the address from the
  // profile when the primary person carries no billing fields (server-created
  // checkouts rehydrate without one), then auto-open the section only when the
  // address still needs input — members with a complete profile address see it
  // pre-filled and collapsed. Waits for the primary person so the async
  // pre-fill/rehydrate doesn't race; by the time items exist the user doc is
  // loaded (the open-checkout query derives from it).
  const membershipAutoOpened = useRef(false)
  useEffect(() => {
    if (!hasMembership || !primary || membershipAutoOpened.current) return
    membershipAutoOpened.current = true
    const hasOwnBilling = !!(
      primary.billingCompany ||
      primary.billingStreet ||
      primary.billingZip ||
      primary.billingCity
    )
    let effective = primaryAddress
    if (!hasOwnBilling && profileBillingAddress) {
      effective = {
        company: profileBillingAddress.company ?? "",
        street: profileBillingAddress.street ?? "",
        zip: profileBillingAddress.zip ?? "",
        city: profileBillingAddress.city ?? "",
      }
      onPrimaryBillingChange?.({
        billingCompany: effective.company,
        billingStreet: effective.street,
        billingZip: effective.zip,
        billingCity: effective.city,
      })
    }
    if (!isAddressComplete(effective, { requireCompany })) {
      setOpenSections((prev) => new Set(prev).add("mitgliedschaft"))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMembership, primary])

  const handleMembershipAddressChange = (patch: Partial<AddressValue>) => {
    if (membershipAddressErrors && Object.keys(membershipAddressErrors).length) {
      setMembershipAddressErrors({})
    }
    onPrimaryBillingChange?.({
      ...(patch.company !== undefined ? { billingCompany: patch.company } : {}),
      ...(patch.street !== undefined ? { billingStreet: patch.street } : {}),
      ...(patch.zip !== undefined ? { billingZip: patch.zip } : {}),
      ...(patch.city !== undefined ? { billingCity: patch.city } : {}),
    })
  }

  const isPhone = useIsPhone()
  const free = total === 0
  const choices: PaymentChoice[] = free ? ["free"] : paymentMethods
  const copy = {
    email: shownEmail(primary?.email ?? ""),
    monthlyDate: firstOfNextMonth(),
  }

  // The commit closes the checkout, and its items drop out of the live
  // query before the close answers: freeze the amount the person is paying
  // for that moment instead of showing it fall to CHF 0.
  const [commitTotal, setCommitTotal] = useState<number | null>(null)
  const shownTotal = submitting && commitTotal !== null ? commitTotal : total
  const commitChoice = (choice: PaymentChoice) => {
    setCommitTotal(total)
    // Synchronous up to the caller's first await: the TWINT window must
    // open inside this click.
    void onCommit(choice)
  }

  // Keep the last choice rendered while step 4 folds away on "Zurück", so
  // the fold animates its content rather than an empty box.
  const lastChoice = useRef<PaymentChoice | null>(null)
  if (paymentChoice) lastChoice.current = paymentChoice
  const shownChoice = paymentChoice ?? lastChoice.current

  // Move focus with the fold: the control that was clicked has just become
  // inert, so keyboard and screen-reader users land on the new content.
  const stepFourRef = useRef<HTMLDivElement>(null)
  // The total sticks just above the footer, whose height changes with the
  // device (stacked buttons on a phone) — measure it rather than guess.
  const footerRef = useRef<HTMLDivElement>(null)
  const [footerHeight, setFooterHeight] = useState(0)
  useEffect(() => {
    const el = footerRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => setFooterHeight(el.offsetHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => toastsAboveFooter(footerRef.current), [])
  const wasChosen = useRef(false)
  useEffect(() => {
    if (paymentChoice && !wasChosen.current) {
      window.scrollTo({ top: 0 })
      stepFourRef.current?.focus({ preventScroll: true })
    } else if (!paymentChoice && wasChosen.current) {
      // The first pay button — or, while they are disabled, "Zurück":
      // focus on a disabled button would be lost to the page.
      const footer = footerRef.current
      ;(
        footer?.querySelector<HTMLButtonElement>('[data-testid^="payment-option-"]:not(:disabled)') ??
        footer?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      )?.focus({ preventScroll: true })
    }
    wasChosen.current = !!paymentChoice
  }, [paymentChoice])

  const handleChoose = (choice: PaymentChoice) => {
    if (hasMembership) {
      const errs = validateAddress(primaryAddress, { requireCompany })
      if (Object.keys(errs).length > 0) {
        setMembershipAddressErrors(errs)
        setOpenSections((prev) => new Set(prev).add("mitgliedschaft"))
        return
      }
    }
    // Wallee's page is the next step, there is nothing to show here first.
    if (choice === "wallee_web") {
      onStartOnline?.()
      return
    }
    onPaymentChoiceChange(choice)
    // The free action is the commit itself: nothing to choose on a
    // step 4 that would only repeat "Abschliessen".
    if (choice === "free") commitChoice("free")
    // Choosing the terminal arms it: the person pays there next.
    if (choice === "wallee_terminal") onStartTerminal?.()
  }

  // Leaving step 4 of a terminal payment stops the terminal first — but
  // not once a card was read: that payment can't be stopped any more.
  const terminalChosen = paymentChoice === "wallee_terminal"
  const terminalRunning =
    terminalChosen && !!terminal && ["processing", "checking"].includes(terminal.phase)
  const terminalArmed =
    terminalChosen && !!terminal && ["preparing", "waiting"].includes(terminal.phase)
  const leaveStepFour = async () => {
    if (terminalChosen) await onAbortTerminal?.()
    onPaymentChoiceChange(null)
  }
  // The amount the terminal charges, once priced: the live total would
  // fall to CHF 0 when Wallee closes the checkout under this page.
  const frameTotal =
    shownChoice === "wallee_terminal" && terminal?.amount != null ? terminal.amount : shownTotal

  const totalMachineMinutes = timedMachineMinutes(nfcItems)
  // Only mention a duration when there is a timed item to sum (issue #653).
  const hasTimedMachine = nfcItems.some(
    (i) => machinePricingModel(i) === "time",
  )
  // A per-piece service (Sandstrahlen) has no usage time to accumulate.
  const allMachinesTimed = nfcItems.every(
    (i) => machinePricingModel(i) === "time",
  )

  return (
    <div className="flex flex-col flex-1 gap-6">
      {submitError && (
        <div
          role="alert"
          data-testid="checkout-submit-error"
          className="rounded-md border border-destructive/50 bg-destructive/5 text-destructive p-4 text-sm"
        >
          {submitError}
        </div>
      )}

      {/* Step 3: the summary, the donation, the total and the payment
          buttons in the footer. Folds away once a method is chosen (step 4). */}
      <Fold open={!paymentChoice}>
      <div className="flex flex-col gap-6">
      {/* Block — Dein Besuch */}
      <SectionEyebrow>Dein Besuch</SectionEyebrow>

      {/* Type-of-cost rows in one bordered card. Issue #262: the
          Vereinsmitgliedschaft section is rendered first and only when a
          membership SKU is in the cart; a membership-only checkout hides the
          three regular buckets below. */}
      <div className="rounded-md border border-border bg-background overflow-hidden">
        {membershipItems.length > 0 && (
          <ExpandableSection
            id="mitgliedschaft"
            icon={<BadgeCheck className="h-4 w-4 text-cog-teal-dark" />}
            title="Vereinsmitgliedschaft"
            summary={
              membershipItems.length === 1
                ? membershipItems[0].description
                : `${membershipItems.length} Positionen`
            }
            amount={membershipCost}
            open={openSections.has("mitgliedschaft")}
            onToggle={() => toggle("mitgliedschaft")}
          >
            <PositionTable
              firstColLabel="Mitgliedschaft"
              rows={membershipItems.map(rowFromItem)}
            />
            <div
              className="mt-4 pt-4 border-t border-border"
              data-testid="membership-address"
            >
              <p className="text-sm text-muted-foreground mb-3">
                Als Verein führen wir ein Mitgliederverzeichnis — dafür
                brauchen wir deine Postadresse.
              </p>
              <AddressFields
                value={primaryAddress}
                errors={membershipAddressErrors}
                onChange={handleMembershipAddressChange}
                includeCompany={requireCompany}
                showEyebrow={false}
                idPrefix="membership-addr"
              />
            </div>
          </ExpandableSection>
        )}

        {badgeItems.length > 0 && (
          <ExpandableSection
            id="badge"
            icon={<Nfc className="h-4 w-4 text-cog-teal-dark" />}
            title="Badge"
            summary={
              badgeItems.length === 1
                ? badgeSummary(badgeItems[0])
                : `${badgeItems.length} Positionen`
            }
            amount={badgeCost}
            open={openSections.has("badge")}
            onToggle={() => toggle("badge")}
          >
            <PositionTable
              firstColLabel="Badge"
              rows={badgeItems.map(rowFromItem)}
            />
            <p className="mt-3 text-sm text-muted-foreground">
              Der Badge wird beim Abschluss deinem Konto zugewiesen.
            </p>
          </ExpandableSection>
        )}

        {!nonWorkshopOnly && (
        <>
        <ExpandableSection
          id="nutzung"
          icon={<Coins className="h-4 w-4 text-cog-teal-dark" />}
          title="Nutzungsgebühren"
          summary={`${persons.length} ${
            persons.length === 1 ? "Person" : "Personen"
          }`}
          amount={personFeesNet}
          open={openSections.has("nutzung")}
          onToggle={() => toggle("nutzung")}
        >
          {/* Read-only: the Nutzungsart is chosen per person on the
              check-in (issue #605). */}
          <ul className="flex flex-col">
            {persons.map((p) => {
              const standard = standardFee(p.userType, config)
              const fee =
                standard === null
                  ? 0
                  : personEntryFee(p, usageType, () => standard)
              return (
                <li
                  key={p.id}
                  data-testid="usage-fee-person"
                  className="grid grid-cols-[1fr_auto] items-center gap-3 py-2 text-sm border-b border-dotted border-border last:border-b-0"
                >
                  <span className="min-w-0">
                    <span className="block font-medium text-foreground truncate">
                      {p.firstName} {p.lastName}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {USER_TYPE_LABELS[p.userType]} ·{" "}
                      {USAGE_TYPE_LABELS[p.usageType]}
                      {p.entryFeeWaivedToday && (
                        <span data-testid="usage-fee-waived-today">
                          {" "}· {WAIVED_TODAY_LABEL}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="font-medium tabular-nums text-right min-w-[70px]">
                    {formatCHF(fee)}
                  </span>
                </li>
              )
            })}
          </ul>
          {declarations.length > 0 && (
            <div
              data-testid="usage-type-declaration"
              className="mt-4 flex items-start gap-[9px] rounded-[6px] border border-oww-gold-border bg-oww-gold-light px-[13px] py-[11px] text-[13px] leading-normal text-oww-gold-text"
            >
              <Info
                className="mt-0.5 size-[15px] flex-none text-oww-gold-dark"
                aria-hidden
              />
              <div className="text-pretty">
                <p>Mit dem Abschluss bestätigst du:</p>
                <ul className="mt-1 list-disc pl-5">
                  {declarations.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </ExpandableSection>

        <ExpandableSection
          id="maschinen"
          icon={<Wrench className="h-4 w-4 text-cog-teal-dark" />}
          title="Maschinen-/Werkzeugnutzung"
          summary={
            nfcItems.length === 0
              ? "Keine Maschinennutzung"
              : `${nfcItems.length} ${
                  nfcItems.length === 1 ? "Maschine" : "Maschinen"
                }${hasTimedMachine ? ` · ${totalMachineMinutes} Min total` : ""}`
          }
          amount={machineCostNet}
          open={openSections.has("maschinen")}
          onToggle={() => toggle("maschinen")}
        >
          {nfcItems.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Keine Maschinen oder Werkzeuge erfasst.
            </p>
          ) : (
            <>
              <PositionTable
                firstColLabel={
                  allMachinesTimed
                    ? "Akkumulierte Nutzungszeit"
                    : "Maschinen / Werkzeuge"
                }
                rows={nfcItems.map(machineRowFromItem)}
              />
              {machinesBlocked ? (
                <div
                  role="alert"
                  data-testid="machine-usage-blocked"
                  className="mt-3 flex items-start gap-2 rounded-[6px] border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-[13px] text-destructive"
                >
                  <AlertCircle className="mt-0.5 size-[15px] flex-none" aria-hidden />
                  <span>
                    Maschinen wurden genutzt, aber alle Personen sind als „
                    {USAGE_TYPE_LABELS.materialbezug}“ erfasst. Wähle im
                    Schritt „Besuch“ für mindestens eine Person eine andere
                    Nutzungsart.
                  </span>
                </div>
              ) : (
                discount.machine < 1 &&
                discountLabel && (
                  <SectionDiscountNote
                    label={discountLabel}
                    text="Maschinengebühren werden nicht verrechnet"
                  />
                )
              )}
            </>
          )}
        </ExpandableSection>

        <ExpandableSection
          id="material"
          icon={<Package className="h-4 w-4 text-cog-teal-dark" />}
          title={materialLabels.title}
          summary={
            materialItems.length === 0
              ? "Kein Material bezogen"
              : `${materialItems.length} ${
                  materialItems.length === 1 ? "Position" : "Positionen"
                }`
          }
          amount={materialCostNet}
          open={openSections.has("material")}
          onToggle={() => toggle("material")}
        >
          {materialItems.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Kein Material bezogen.
            </p>
          ) : (
            <>
              <PositionTable
                firstColLabel={materialLabels.column}
                rows={materialItems.map(rowFromItem)}
              />
              {discount.material < 1 && discountLabel && (
                <SectionDiscountNote
                  label={discountLabel}
                  text={`${materialLabels.waived} ${materialLabels.waivedVerb} nicht verrechnet`}
                />
              )}
            </>
          )}
        </ExpandableSection>
        </>
        )}
      </div>

      {/* Spende — gold card, sits below items */}
      <SpendeCard
        spende={manualTip}
        onSpendeChange={handleManualTipChange}
        roundUpEnabled={roundUpEnabled}
        roundUpBase={roundBase}
        roundUpOptions={roundOpts}
        roundUpTarget={activeTarget}
        roundUpDelta={effectiveRoundUp}
        onRoundUpToggle={handleRoundUpToggle}
        onRoundUpTarget={handleRoundUpTarget}
        startCollapsed={isPhone}
      />

      {/* Total — gold-swash highlight under amount. Sticks above the
          footer while the summary scrolls, so the amount the footer's
          buttons pay stays in view (#833). */}
      <div
        data-testid="checkout-total"
        className="sticky z-10 bg-background flex items-baseline justify-between pt-4 pb-3 border-t-2 border-foreground"
        style={{ bottom: footerHeight }}
      >
        <span className="font-heading font-bold text-2xl">Total</span>
        <div className="text-right">
          <span className="relative inline-block font-heading font-bold text-3xl tabular-nums">
            <span
              aria-hidden
              className="absolute left-[-4px] right-[-4px] bottom-[5px] h-[11px] bg-oww-gold opacity-70 -rotate-1 -z-10"
            />
            {formatCHF(total)}
          </span>
          <span className="block text-xs text-muted-foreground mt-1">
            keine MWST.
          </span>
        </div>
      </div>
      </div>
      </Fold>

      {/* Step 4: the chosen method under the "Zu bezahlen" strip. */}
      <Fold open={!!paymentChoice}>
        {shownChoice && (
          <div ref={stepFourRef} tabIndex={-1} className="outline-none">
            <PaymentFrame amount={frameTotal} free={frameTotal === 0}>
              <PaymentStep
                choice={shownChoice}
                copy={copy}
                committing={submitting}
                onCommit={() => commitChoice(shownChoice)}
                terminal={terminal}
                onTerminalRetry={onStartTerminal}
              />
            </PaymentFrame>
          </div>
        )}
      </Fold>

      <div className="flex-1" />

      {/* Sticky bottom navigation */}
      <div
        ref={footerRef}
        className="sticky bottom-0 z-20 -mx-4 sm:-mx-6 px-4 sm:px-6 py-3 bg-background border-t border-border flex gap-3 justify-between items-stretch sm:items-center"
      >
        {/* Until the commit "Zurück" leaves step 4 for an editable step 3
            (the donation and round-up survive: this component stays
            mounted); on step 3 it goes back to the visit. */}
        {/* A terminal that waits offers "Abbrechen"; once a card was read
            nothing leaves step 4 until the terminal answers (ADR-0051). */}
        {terminalRunning ? (
          <span />
        ) : terminalArmed ? (
          <button
            type="button"
            data-testid="terminal-cancel"
            className={cn(FOOTER_BUTTON, "gap-2 px-4 text-sm font-bold text-foreground border border-border bg-white hover:bg-muted transition-colors")}
            onClick={() => void leaveStepFour()}
          >
            Abbrechen
          </button>
        ) : (
          <button
            type="button"
            aria-label="Zurück"
            className={cn(
              FOOTER_BUTTON,
              "shrink-0 gap-2 px-3.5 sm:px-4 text-sm font-bold text-cog-teal border border-cog-teal bg-white hover:bg-cog-teal-light transition-colors disabled:opacity-50",
            )}
            onClick={paymentChoice ? () => void leaveStepFour() : onBack}
            disabled={submitting || startingOnline}
          >
            <ArrowLeft className="h-4 w-4" />
            {/* On a phone the arrow alone, so the pay buttons get the width. */}
            <span className={paymentChoice ? undefined : "hidden sm:inline"}>Zurück</span>
          </button>
        )}
        {/* Step 3's payment buttons (#833). Unmounted on step 4: its own
            commit button sits in the box, not the footer. */}
        {!paymentChoice && (
          <PaymentFooterButtons
            choices={choices}
            onChoose={handleChoose}
            disabled={submitting || startingOnline || total < 0 || machinesBlocked}
            busyChoice={startingOnline ? "wallee_web" : null}
            waitingChoice={onlineReady ? null : "wallee_web"}
          />
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

function SectionEyebrow({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-[13px] font-heading font-bold uppercase tracking-[0.08em] text-cog-teal-dark">
      {children}
    </div>
  )
}

/**
 * Inline note explaining why a section was discounted/waived (issue #284).
 * Marco's complaint was that a checkout silently showed full prices but a
 * CHF 0.00 total — this spells out the reason on the section itself.
 */
function SectionDiscountNote({ label, text }: { label: string; text: string }) {
  return (
    <p
      data-testid="section-discount-note"
      className="mt-3 text-[13px] italic text-cog-teal-dark"
    >
      {label}: {text}
    </p>
  )
}

interface ExpandableSectionProps {
  id: string
  icon: React.ReactNode
  title: string
  summary: string
  amount: number
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}

function ExpandableSection({
  id,
  icon,
  title,
  summary,
  amount,
  open,
  onToggle,
  children,
}: ExpandableSectionProps) {
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-detail`}
        onClick={onToggle}
        className="w-full grid grid-cols-[auto_1fr_auto] items-center gap-3 sm:gap-4 px-4 sm:px-5 py-4 text-left border-b border-border/60 last:border-b-0 hover:bg-muted/30 transition-colors data-[open=true]:bg-transparent"
        data-open={open}
      >
        <span
          className={cn(
            "flex h-6 w-6 items-center justify-center text-muted-foreground transition-transform",
            open && "rotate-90 text-cog-teal-dark",
          )}
        >
          <ChevronRight className="h-4 w-4" />
        </span>
        <span className="min-w-0">
          <div className="flex items-center gap-2 min-w-0 font-heading font-bold text-[15px] text-foreground leading-tight">
            <span className="flex-shrink-0">{icon}</span>
            {/* truncate (not break-words): long compound titles like
                "Maschinen-/Werkzeugnutzung" must collapse to a single line with
                an ellipsis on narrow mobile widths rather than breaking
                mid-word (issue #446). */}
            <span className="min-w-0 truncate">{title}</span>
          </div>
          <span className="block mt-1 text-[13px] text-muted-foreground truncate">
            {summary}
          </span>
        </span>
        <span className="font-semibold text-[15px] tabular-nums text-right min-w-[90px]">
          {formatCHF(amount)}
        </span>
      </button>
      {/* CSS-only expand animation: grid-rows transitions between 0fr and 1fr,
          while the inner cell uses min-h-0 + overflow-hidden so the natural
          content height drives the animated extent. */}
      <div
        id={`${id}-detail`}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out border-border/60 last:border-b-0",
          open
            ? "grid-rows-[1fr] opacity-100 border-b"
            : "grid-rows-[0fr] opacity-0 border-b-0",
        )}
        aria-hidden={!open}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="px-5 sm:px-6 pl-12 sm:pl-14 pr-5 sm:pr-6 pt-4 pb-5 bg-muted/30">
            {children}
          </div>
        </div>
      </div>
    </>
  )
}

interface SpendeCardProps {
  spende: number
  onSpendeChange: (v: number) => void
  roundUpEnabled: boolean
  /** Base amount being rounded — needed so {@link roundUpOptionLabel}
   *  can decide whether the smallest option truly is the "next franc". */
  roundUpBase: number
  /** Available round-up targets in ascending order. The first entry is
   *  the "natural next step" (next franc / 0.50). */
  roundUpOptions: number[]
  /** Currently selected target, or null when no options are available. */
  roundUpTarget: number | null
  roundUpDelta: number
  onRoundUpToggle: (enabled: boolean) => void
  onRoundUpTarget: (target: number) => void
  /**
   * Phone: start folded to one line (heart, title, the amount once set,
   * chevron) so the payment options are in view; a tap opens it.
   */
  startCollapsed?: boolean
}

/** Permissive numeric pattern accepted while typing: digits with at most one
 *  `.` or `,` separator. Empty string is also accepted so the field can be
 *  fully cleared. */
const SPENDE_TYPING_PATTERN = /^(?:|\d*(?:[.,]\d*)?)$/

export function SpendeCard({
  spende,
  onSpendeChange,
  roundUpEnabled,
  roundUpBase,
  roundUpOptions: roundOpts,
  roundUpTarget,
  roundUpDelta,
  onRoundUpToggle,
  onRoundUpTarget,
  startCollapsed = false,
}: SpendeCardProps) {
  const [expanded, setExpanded] = useState(!startCollapsed)
  // Raw text the user is typing. Decoupled from `spende` so a keystroke like
  // "20" survives the parse-and-reformat round-trip that previously stripped
  // trailing zeros.
  const [text, setText] = useState(() => (spende > 0 ? spende.toFixed(2) : ""))
  const focusedRef = useRef(false)

  // Sync from external `spende` only while the field is unfocused. This keeps
  // the displayed text canonical when the parent updates `spende` (rare today
  // but cheap to be safe), without clobbering mid-typing input.
  useEffect(() => {
    if (focusedRef.current) return
    const canonical = spende > 0 ? spende.toFixed(2) : ""
    // Avoid spurious updates when the existing text already parses to the
    // same value (e.g. "20" vs "20.00" while focused-then-blurred elsewhere).
    const parsed = parseFloat(text.replace(",", ".")) || 0
    if (parsed !== spende) setText(canonical)
  }, [spende, text])

  if (!expanded) {
    const amount = spende + (roundUpEnabled ? roundUpDelta : 0)
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-expanded={false}
        className="w-full rounded-md border border-oww-gold-border bg-oww-gold-light px-5 py-3.5 flex items-center gap-2 text-left font-heading font-bold text-base text-oww-gold-text"
      >
        <Heart className="h-4 w-4 text-oww-gold-dark" />
        <span className="flex-1">Trinkgeld/Spende</span>
        {amount > 0 && (
          <span className="text-sm font-semibold tabular-nums">{formatCHF(amount)}</span>
        )}
        <ChevronDown className="h-4 w-4 text-oww-gold-dark" />
      </button>
    )
  }

  return (
    <div className="rounded-md border border-oww-gold-border bg-oww-gold-light p-5 sm:p-6 grid sm:grid-cols-[1fr_auto] gap-4 sm:gap-6 items-start">
      <div className="min-w-0">
        <div className="flex items-center gap-2 font-heading font-bold text-base text-oww-gold-text">
          <Heart className="h-4 w-4 text-oww-gold-dark" />
          Trinkgeld/Spende
        </div>
        <p className="mt-1 text-[14px] leading-relaxed text-oww-gold-text">
          Hast du bei uns einen tollen Tag erlebt, dir wurde von unseren
          erfahrenen Vereinsmitgliedern geholfen oder am Fachabend konntest du
          von unseren Profis profitieren? Dann freuen wir uns über einen
          Zustupf.
        </p>
      </div>
      <div className="self-center justify-self-end">
        <div className="relative inline-flex items-center">
          <span className="absolute left-3.5 text-xs font-medium text-oww-gold-text-muted pointer-events-none">
            CHF
          </span>
          <input
            type="text"
            inputMode="decimal"
            placeholder="0.00"
            value={text}
            onFocus={() => {
              focusedRef.current = true
            }}
            onChange={(e) => {
              const raw = e.target.value
              if (!SPENDE_TYPING_PATTERN.test(raw)) return
              setText(raw)
              const v = parseFloat(raw.replace(",", ".")) || 0
              onSpendeChange(v)
            }}
            onBlur={() => {
              focusedRef.current = false
              const v = parseFloat(text.replace(",", ".")) || 0
              setText(v > 0 ? v.toFixed(2) : "")
              if (v !== spende) onSpendeChange(v)
            }}
            aria-label="Trinkgeld/Spende"
            className="w-[140px] h-11 pl-12 pr-3.5 rounded-md border border-oww-gold-border bg-background text-base font-semibold tabular-nums text-oww-gold-text text-right placeholder:text-oww-gold-border placeholder:font-normal focus:outline-none focus:border-oww-gold-dark focus:ring-2 focus:ring-oww-gold-dark/20"
          />
        </div>
      </div>

      {roundOpts.length > 0 && roundUpTarget != null && (
        <div className="sm:col-span-2 pt-3.5 border-t border-dashed border-oww-gold-border/70 flex flex-wrap items-center gap-x-2 gap-y-2 text-sm text-oww-gold-text">
          {/* Checkbox + its own label own the toggle; the select is a
              sibling so clicking it doesn't bubble up and toggle the
              checkbox. */}
          <label className="inline-flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={roundUpEnabled}
              onChange={(e) => onRoundUpToggle(e.target.checked)}
              className="h-4 w-4 accent-oww-gold-dark cursor-pointer"
              aria-label="Aufrunden"
            />
            <span>Auf</span>
          </label>
          <select
            value={String(roundUpTarget)}
            onChange={(e) => onRoundUpTarget(parseFloat(e.target.value))}
            aria-label="Aufrunden-Ziel"
            className="appearance-none bg-transparent border-0 border-b border-dashed border-oww-gold-dark/70 text-base md:text-sm text-oww-gold-text font-semibold pr-5 pl-1 py-0.5 cursor-pointer focus:outline-none focus:border-oww-gold-dark"
            style={{
              backgroundImage:
                "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 24 24' fill='none' stroke='%23a07c00' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'/></svg>\")",
              backgroundRepeat: "no-repeat",
              backgroundPosition: "right 2px center",
            }}
          >
            {roundOpts.map((target, i) => (
              <option key={target} value={String(target)}>
                {roundUpOptionLabel(target, roundUpBase, i === 0)}
              </option>
            ))}
          </select>
          <span>aufrunden</span>
          {roundUpEnabled && roundUpDelta > 0 && (
            <span className="ml-auto text-xs font-medium tabular-nums text-oww-gold-text-muted">
              + {formatCHF(roundUpDelta)}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

