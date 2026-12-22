// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { Checkbox } from "@modules/components/ui/checkbox"
import { Label } from "@modules/components/ui/label"
import { formatCHF } from "@modules/lib/format"
import {
  USER_TYPE_LABELS,
  type UsageGroup,
  type UsageType,
  type UserType,
} from "@modules/lib/pricing"
import { X } from "lucide-react"
import { useId } from "react"
import type { CheckoutPerson, PersonsAction } from "./use-checkout-state"
import { ErrorBadge, FIELD_INPUT_OK, FIELD_INPUT_ERR } from "./field-error"
import { UsageTypeSelect } from "./usage-type-select"
import { WAIVED_TODAY_LABEL } from "./same-day-waiver"

/**
 * Shared remove (X) affordance for a person on /checkin. Used by both the
 * compact IdentityStrip (signed-in / family members) and the full PersonCard
 * (walk-in guests) so the button looks and sits the same — a right-aligned
 * round icon button — regardless of which card type a person renders as.
 */
export function RemovePersonButton({
  index,
  onRemove,
}: {
  index: number
  onRemove: () => void
}) {
  return (
    <button
      type="button"
      onClick={onRemove}
      aria-label={`Person ${index + 1} entfernen`}
      className="inline-flex shrink-0 items-center justify-center h-8 w-8 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
    >
      <X className="h-4 w-4" />
    </button>
  )
}

/** What a person's Nutzungsart control needs to know (issue #605). */
export interface PersonUsageProps {
  /** Guest check-in: the group types are offered to nobody. */
  anonymous: boolean
  /** Anyone besides this person is on the visit. */
  othersPresent: boolean
  /** The identified person's Workspace groups (CHK-51, ADR-0053). */
  ownerGroups: readonly UsageGroup[]
  /** Live usage fee for this person; null while the pricing config is missing. */
  fee: number | null
  /** Already billed on an earlier visit today (CHK-37): `fee` is 0. */
  waivedToday?: boolean
}

const COLUMN_LABEL = "text-sm font-bold"

/**
 * The Nutzungsart and Nutzungsgebühr columns of one person on the check-in
 * (issue #605). Shared by the identity strip and the guest card so both sit
 * in the same three-column grid. Two grid cells — the caller owns the grid.
 */
export function PersonUsageColumns({
  person,
  index,
  isOwner,
  usage,
  error,
  onChange,
}: {
  person: CheckoutPerson
  index: number
  isOwner: boolean
  usage: PersonUsageProps
  /** Why the chosen type can't stay. */
  error?: string
  onChange: (t: UsageType) => void
}) {
  const id = useId()
  const who = `${person.firstName} ${person.lastName}`.trim() || `Person ${index + 1}`
  return (
    <>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor={`${id}-usage`} className={COLUMN_LABEL}>
          Nutzungsart
        </Label>
        <UsageTypeSelect
          id={`${id}-usage`}
          // Says whose it is: several persons each have one (issue #663).
          ariaLabel={`Nutzungsart ${who}`}
          value={person.usageType}
          onChange={onChange}
          anonymous={usage.anonymous}
          isOwner={isOwner}
          othersPresent={usage.othersPresent}
          ownerGroups={usage.ownerGroups}
        />
        {error && <ErrorBadge message={error} />}
      </div>
      <div className="flex items-baseline gap-3 sm:block sm:space-y-1.5">
        <div className={COLUMN_LABEL}>Nutzungsgebühr</div>
        <div
          data-testid="person-usage-fee"
          className="text-sm tabular-nums sm:flex sm:h-[34px] sm:items-center"
        >
          {usage.fee === null ? "–" : formatCHF(usage.fee)}
        </div>
        {usage.waivedToday && (
          <div
            data-testid="person-usage-fee-waived-today"
            className="text-xs text-muted-foreground"
          >
            {WAIVED_TODAY_LABEL}
          </div>
        )}
      </div>
    </>
  )
}

interface PersonCardProps {
  person: CheckoutPerson
  index: number
  showTerms: boolean
  dispatch: React.Dispatch<PersonsAction>
  errors?: Record<string, string>
  touched?: Record<string, boolean>
  submitted?: boolean
  onBlur?: (field: string) => void
  /** Override the card title (e.g. "Eingeloggt" for account users) */
  title?: string
  /** Sign-out affordance shown below the pre-filled fields */
  onSignOut?: () => void
  /** Parent-controlled remove. Omitted when this person can't be removed
   *  (e.g. the only person, or the last account-linked member). */
  onRemove?: () => void
  /** When true, render editable inputs even for a pre-filled person.
   *  Anonymous walk-ins pass this so their rehydrated roster stays
   *  correctable; identity-linked pre-fills (signed-in user, family
   *  member) leave it false and render read-only. */
  editable?: boolean
  /**
   * Offer Firma among the user types. Only the first person of a guest
   * check-in can be a company (CHK-28); further persons are adult or child.
   */
  allowFirma?: boolean
  /** The person's Nutzungsart + fee columns (issue #605). */
  usage?: PersonUsageProps
  /**
   * Offer "Für nächstes Mal speichern": an identified session's typed-in
   * person (issue #605).
   */
  canSave?: boolean
}

function showError(
  field: string,
  errors?: Record<string, string>,
  touched?: Record<string, boolean>,
  submitted?: boolean,
): string | null {
  const msg = errors?.[field]
  if (!msg) return null
  if (submitted || touched?.[field]) return msg
  return null
}

// Field styling + ErrorBadge now live in ./field-error (shared with the
// pinned-hours and material-picker fields). Aliased to the historic names to
// keep the rest of this file untouched.
const INPUT_OK = FIELD_INPUT_OK
const INPUT_ERR = FIELD_INPUT_ERR

export function PersonCard({
  person,
  index,
  dispatch,
  errors,
  touched,
  submitted,
  onBlur,
  title,
  onSignOut,
  onRemove,
  editable,
  allowFirma = true,
  usage,
  canSave = false,
}: PersonCardProps) {
  const update = (updates: Partial<CheckoutPerson>) =>
    dispatch({ type: "UPDATE_PERSON", id: person.id, updates })

  const showBillingAddress = person.userType === "firma"
  // A rehydrated company keeps its type even where Firma isn't offered.
  const userTypeOptions = (
    Object.entries(USER_TYPE_LABELS) as [UserType, string][]
  ).filter(
    ([value]) => allowFirma || value !== "firma" || person.userType === "firma",
  )
  // Identity-linked pre-fills render read-only; anonymous walk-ins pass
  // `editable` so a rehydrated person can still be corrected in place.
  const readOnly = person.isPreFilled && !editable

  // Issue #663: inputs need an accessible name that also says *which* card
  // they belong to ("Person 2 Vorname") — the visible heading isn't part of
  // the label, so a visually-hidden prefix carries it into every label.
  const idPrefix = useId()
  const fieldId = (field: string) => `${idPrefix}-${field}`
  // The separating space sits *outside* the span: accessible-name
  // computation trims each element's text, so a space inside would vanish.
  const cardName = (
    <>
      <span className="sr-only">
        {title === undefined || title === "" ? `Person ${index + 1}` : title}
      </span>{" "}
    </>
  )

  const err = (field: string) => showError(field, errors, touched, submitted)
  const fieldCls = (field: string) => (err(field) ? INPUT_ERR : INPUT_OK)
  const wrapCls = (field: string) =>
    `space-y-1${err(field) ? " bg-[#fce4e4] p-2 -m-2 rounded-sm" : ""}`

  return (
    <div
      data-testid="person-card"
      // Issue #246: enter animation on mount (no exit — would require a
      // <Presence> wrapper which is overkill for this list).
      className="bg-[rgba(204,204,204,0.2)] rounded-[10px] p-5 sm:p-[25px] space-y-4 animate-in fade-in slide-in-from-top-2 duration-200"
    >
      {/*
        Heading row: title on the left, remove (X) on the right — the same
        right-aligned placement as the IdentityStrip so a mixed roster
        (signed-in strip + guest card) has its remove affordances lined up.
        The wrapping h3 keeps the row height stable across card types.
      */}
      {(title === undefined || title || onRemove) && (
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-heading text-sm font-bold text-cog-teal-dark">
            {title === undefined ? `Person ${index + 1}` : title}
          </h3>
          {onRemove && <RemovePersonButton index={index} onRemove={onRemove} />}
        </div>
      )}

      {readOnly ? (
        <div className="space-y-3">
          {/* No e-mail address here (#668, CHK-55): at the kiosk a found
              badge must not reveal the addresses typed in for others. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <Label className="text-sm font-bold">Vorname</Label>
              <p className="text-sm">{person.firstName}</p>
            </div>
            <div className="space-y-1">
              <Label className="text-sm font-bold">Nachname</Label>
              <p className="text-sm">{person.lastName}</p>
            </div>
          </div>
          {onSignOut && (
            <div className="border-t border-border/50 pt-2">
              <button
                type="button"
                className="text-sm text-muted-foreground hover:text-foreground transition-colors"
                onClick={onSignOut}
              >
                Du bist nicht {person.firstName} {person.lastName}?{" "}
                <span className="underline">Abmelden</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className={wrapCls("firstName")}>
            <Label htmlFor={fieldId("firstName")} className="text-sm font-bold">
              {cardName}
              Vorname<span className="text-[#cc2a24]">*</span>
            </Label>
            <input
              id={fieldId("firstName")}
              value={person.firstName}
              onChange={(e) => update({ firstName: e.target.value })}
              onBlur={() => onBlur?.("firstName")}
              className={fieldCls("firstName")}
            />
            {err("firstName") && <ErrorBadge message={err("firstName")!} />}
          </div>
          <div className={wrapCls("lastName")}>
            <Label htmlFor={fieldId("lastName")} className="text-sm font-bold">
              {cardName}
              Nachname<span className="text-[#cc2a24]">*</span>
            </Label>
            <input
              id={fieldId("lastName")}
              value={person.lastName}
              onChange={(e) => update({ lastName: e.target.value })}
              onBlur={() => onBlur?.("lastName")}
              className={fieldCls("lastName")}
            />
            {err("lastName") && <ErrorBadge message={err("lastName")!} />}
          </div>
          <div className={wrapCls("email")}>
            <Label htmlFor={fieldId("email")} className="text-sm font-bold">
              {cardName}
              E-Mail{index === 0 && <span className="text-[#cc2a24]">*</span>}
            </Label>
            <input
              id={fieldId("email")}
              value={person.email}
              onChange={(e) => update({ email: e.target.value })}
              onBlur={() => onBlur?.("email")}
              className={fieldCls("email")}
            />
            {err("email") && <ErrorBadge message={err("email")!} />}
          </div>
        </div>
      )}

      {/* Nutzer:in | Nutzungsart | Nutzungsgebühr — the same three
          columns as the identity strip (issue #605). */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {readOnly ? (
          <div className="space-y-1">
            <Label className="text-sm font-bold">Nutzer:in</Label>
            <p className="text-sm">{USER_TYPE_LABELS[person.userType]}</p>
          </div>
        ) : (
          <div className="space-y-1">
            <Label id={fieldId("userType-label")} className="text-sm font-bold">
              {cardName}
              Nutzer:in
            </Label>
            <div
              role="radiogroup"
              aria-labelledby={fieldId("userType-label")}
              className="flex flex-wrap gap-x-3 gap-y-1 pt-1"
            >
              {userTypeOptions.map(([value, label]) => (
                <label key={value} className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <span
                    className={`inline-flex items-center justify-center h-4 w-4 rounded-full border ${
                      person.userType === value
                        ? "border-cog-teal bg-cog-teal"
                        : "border-[#ccc] bg-white"
                    }`}
                  >
                    {person.userType === value && (
                      <span className="h-1.5 w-1.5 rounded-full bg-white" />
                    )}
                  </span>
                  <input
                    type="radio"
                    name={`userType-${person.id}`}
                    checked={person.userType === value}
                    onChange={() => update({ userType: value })}
                    className="sr-only"
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>
        )}
        {usage && (
          <PersonUsageColumns
            person={person}
            index={index}
            isOwner={false}
            usage={usage}
            onChange={(usageType) => update({ usageType })}
          />
        )}
      </div>

      {canSave && (
        <div className="flex items-start gap-3 border-t border-border/60 pt-4">
          <Checkbox
            id={fieldId("save")}
            className="mt-0.5 bg-white"
            checked={person.saveForLater === true}
            onCheckedChange={(checked) =>
              update({ saveForLater: checked === true })
            }
          />
          <div className="space-y-0.5">
            <Label htmlFor={fieldId("save")} className="text-sm font-normal">
              {cardName}
              Für nächstes Mal speichern
            </Label>
            <p className="text-xs text-muted-foreground">
              Gespeichert werden nur Name und Nutzer:in. Du kannst die Person
              jederzeit wieder löschen.
            </p>
          </div>
        </div>
      )}

      {/* Billing address for Firma */}
      {showBillingAddress && (
        <div className="space-y-3 border-t pt-4">
          <Label className="text-sm font-bold">Rechnungsadresse</Label>
          {readOnly ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <Label className="text-sm">Firma</Label>
                <p className="text-sm">{person.billingCompany}</p>
              </div>
              <div className="space-y-1">
                <Label className="text-sm">Strasse / Nr.</Label>
                <p className="text-sm">{person.billingStreet}</p>
              </div>
              <div className="space-y-1">
                <Label className="text-sm">PLZ</Label>
                <p className="text-sm">{person.billingZip}</p>
              </div>
              <div className="space-y-1">
                <Label className="text-sm">Ort</Label>
                <p className="text-sm">{person.billingCity}</p>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className={wrapCls("billingCompany")}>
                <Label htmlFor={fieldId("billingCompany")} className="text-sm">
                  {cardName}
                  Firma<span className="text-[#cc2a24]">*</span>
                </Label>
                <input
                  id={fieldId("billingCompany")}
                  value={person.billingCompany ?? ""}
                  onChange={(e) => update({ billingCompany: e.target.value })}
                  onBlur={() => onBlur?.("billingCompany")}
                  className={fieldCls("billingCompany")}
                />
                {err("billingCompany") && <ErrorBadge message={err("billingCompany")!} />}
              </div>
              <div className={wrapCls("billingStreet")}>
                <Label htmlFor={fieldId("billingStreet")} className="text-sm">
                  {cardName}
                  Strasse / Nr.<span className="text-[#cc2a24]">*</span>
                </Label>
                <input
                  id={fieldId("billingStreet")}
                  value={person.billingStreet ?? ""}
                  onChange={(e) => update({ billingStreet: e.target.value })}
                  onBlur={() => onBlur?.("billingStreet")}
                  className={fieldCls("billingStreet")}
                />
                {err("billingStreet") && <ErrorBadge message={err("billingStreet")!} />}
              </div>
              <div className={wrapCls("billingZip")}>
                <Label htmlFor={fieldId("billingZip")} className="text-sm">
                  {cardName}
                  PLZ<span className="text-[#cc2a24]">*</span>
                </Label>
                <input
                  id={fieldId("billingZip")}
                  value={person.billingZip ?? ""}
                  onChange={(e) => update({ billingZip: e.target.value })}
                  onBlur={() => onBlur?.("billingZip")}
                  className={fieldCls("billingZip")}
                />
                {err("billingZip") && <ErrorBadge message={err("billingZip")!} />}
              </div>
              <div className={wrapCls("billingCity")}>
                <Label htmlFor={fieldId("billingCity")} className="text-sm">
                  {cardName}
                  Ort<span className="text-[#cc2a24]">*</span>
                </Label>
                <input
                  id={fieldId("billingCity")}
                  value={person.billingCity ?? ""}
                  onChange={(e) => update({ billingCity: e.target.value })}
                  onBlur={() => onBlur?.("billingCity")}
                  className={fieldCls("billingCity")}
                />
                {err("billingCity") && <ErrorBadge message={err("billingCity")!} />}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
