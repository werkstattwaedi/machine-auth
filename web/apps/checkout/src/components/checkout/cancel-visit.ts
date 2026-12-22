// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Cancelling a visit nothing is recorded on (CHK-57): texts and refusals. */

import { isCheckoutStale } from "@modules/lib/session-day"

/** Why a visit with something recorded can't be cancelled (CHK-58). */
export const CANCEL_HAS_COSTS_REASON =
  "Nicht möglich: Auf deinem Besuch ist schon etwas erfasst. Das Team vor Ort hilft dir weiter."

/**
 * The same, for what is recorded: only machine time needs the team, the rest
 * the person can take off again on the Material step.
 */
export function cancelBlockedReason(
  items: readonly { origin?: string; catalogId?: string | null }[],
  catalog: { membershipId: string | null; badgeId: string | null },
): string {
  if (items.some((i) => i.origin === "nfc")) {
    return "Nicht möglich: Auf deinem Besuch ist schon Maschinenzeit erfasst. Das Team vor Ort hilft dir weiter."
  }
  const holds = (id: string | null) =>
    id !== null && items.some((i) => i.catalogId === id)
  const other = items.some(
    (i) =>
      !i.catalogId ||
      (i.catalogId !== catalog.membershipId && i.catalogId !== catalog.badgeId),
  )
  const recorded = [
    other && "Material",
    holds(catalog.membershipId) && "eine Mitgliedschaft",
    holds(catalog.badgeId) && "ein Badge",
  ].filter(Boolean)
  return `Nicht möglich: Auf deinem Besuch ist ${recorded.join(" und ")} erfasst. Entferne das zuerst im Schritt «Material».`
}

/** The callable's `details.reason` → what the person can do about it. */
const REFUSALS: Record<string, string> = {
  "has-costs": CANCEL_HAS_COSTS_REASON,
  "not-open": "Dieser Besuch ist nicht mehr offen.",
  "machine-running":
    "Nicht möglich: Mit deinem Badge scheint noch eine Maschine zu laufen. Läuft keine, hilft dir das Team vor Ort.",
  "payment-pending":
    "Nicht möglich: Für diesen Besuch läuft noch eine Zahlung. Versuche es in ein paar Minuten nochmals.",
  "online-payment-pending":
    "Nicht möglich: Für diesen Besuch läuft noch eine Online-Zahlung. Öffne sie im Check Out mit «Online bezahlen» und schliesse sie ab oder brich sie dort ab.",
}

/**
 * The server refused for a reason the person should read. The `oww/` code
 * makes `useAsyncMutation` show the message as it is.
 */
export class CancelVisitRefusedError extends Error {
  readonly code = "oww/cancel-visit-refused"
}

/** A known refusal as `CancelVisitRefusedError`, anything else unchanged. */
export function asCancelRefusal(err: unknown): unknown {
  const reason = (err as { details?: { reason?: unknown } | null } | null)
    ?.details?.reason
  const message =
    typeof reason === "string" && Object.hasOwn(REFUSALS, reason)
      ? REFUSALS[reason]
      : undefined
  return message ? new CancelVisitRefusedError(message) : err
}

const TIME = new Intl.DateTimeFormat("de-CH", {
  timeZone: "Europe/Zurich",
  hour: "2-digit",
  minute: "2-digit",
})
const DATE = new Intl.DateTimeFormat("de-CH", {
  timeZone: "Europe/Zurich",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
})

/**
 * Names the visit by its start. There is no time limit on cancelling, so it
 * can be one from an earlier day, reached back from Check Out.
 */
export function cancelVisitDescription(
  openedAt: Date | null,
  now: Date = new Date(),
): string {
  const visit = !openedAt
    ? "Dein Besuch"
    : isCheckoutStale(openedAt, now)
      ? `Dein Besuch vom ${DATE.format(openedAt)}, ${TIME.format(openedAt)}`
      : `Dein Besuch von heute ${TIME.format(openedAt)}`
  return `${visit} wird storniert. Es entstehen keine Kosten.`
}
