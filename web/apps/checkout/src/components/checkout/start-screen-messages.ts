// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** What the kiosk says after a reset. */

export function startedMessage(firstName: string): string {
  return `Besuch von ${firstName} gestartet. Viel Spass in der Werkstatt!`
}

/** The toast that says so: the only one that outlives the next person's tap,
 * for whoever is still there to read it. */
export const STARTED_TOAST_ID = "kiosk-visit-started"

export const CANCELLED_MESSAGE =
  "Besuch storniert, es entstehen keine Kosten. Bis bald!"

export function triedMessage(firstName: string): string {
  return `Alles klar, es wurde nichts gestartet. Bis bald, ${firstName}!`
}
