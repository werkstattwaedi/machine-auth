// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** What the kiosk says after a reset, or on a second badge's greeting. */

export function startedMessage(firstName: string): string {
  return `Besuch von ${firstName} gestartet. Viel Spass in der Werkstatt!`
}

/** The same on the next person's greeting, who isn't the one to wish fun. */
export function startedNotice(firstName: string): string {
  return `Besuch von ${firstName} gestartet.`
}

export const CANCELLED_MESSAGE =
  "Besuch storniert, es entstehen keine Kosten. Bis bald!"

export function triedMessage(firstName: string): string {
  return `Alles klar, es wurde nichts gestartet. Bis bald, ${firstName}!`
}
