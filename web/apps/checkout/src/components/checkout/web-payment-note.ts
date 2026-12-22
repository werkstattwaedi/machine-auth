// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Which visit this browser is paying online (ADR-0055). The way to Wallee and
 * back clears the page's memory, and once the payment is settled the visit is
 * no longer found as the open one. localStorage, because a TWINT app may come
 * back into a new tab. Holds ids only, and only for the session that left.
 */

const KEY = "oww.webPayment"

export interface WebPaymentNote {
  uid: string
  checkoutId: string
  /** The result was shown: say it again only when the address asks for it. */
  seen: boolean
}

export function readWebPaymentNote(uid: string | null): WebPaymentNote | null {
  if (!uid) return null
  try {
    const note = JSON.parse(localStorage.getItem(KEY) ?? "null") as WebPaymentNote | null
    return note?.uid === uid && typeof note.checkoutId === "string" ? note : null
  } catch {
    return null
  }
}

export function writeWebPaymentNote(note: WebPaymentNote): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(note))
  } catch {
    // Storage full or blocked: the open visit's attempt still leads back.
  }
}

export function forgetWebPaymentNote(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // As above.
  }
}
