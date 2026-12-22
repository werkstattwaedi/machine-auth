// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The shared "Von vorne beginnen" / kiosk "Neuer Checkout" reset primitive
// (issue #415), extracted from wizard-context so the kiosk-unification logic is
// unit-testable in isolation (the full WizardProvider has too many deps to
// render cheaply).
//
// Both reset affordances must give the *same strong wipe*: in the kiosk
// (`bridge.available`) we clear the volatile Electron partition — IndexedDB +
// the previous user's Firebase Auth — via `bridge.resetSession()` before the
// hard reload. In a browser tab there's no bridge, so `signOut` + reload is the
// in-process reset.

import { untilServerReachable } from "@modules/lib/server-reachable"
import {
  announceReset,
  isBadgeTakingOver,
  pageIsReplaced,
  tapsChecked,
  wipeStep,
} from "./page-replacement"
import { saveEditsBeforeWipe } from "./kiosk-session-guard"
import { flushTerminalReport } from "./pending-terminal-report"

export interface StartOverDeps {
  signOut: () => Promise<void>
  bridgeAvailable: boolean
  resetSession: () => Promise<void>
  /** Hard navigation (window.location.replace) to the fresh /checkin target. */
  reload: (target: string) => void
  kiosk: boolean
  /**
   * First name of the visitor whose visit was just started (issue #732). The
   * bridge reset wipes storage, so the start-screen toast ("Besuch von …
   * gestartet") can only ride through the reload in the URL.
   */
  startedHint?: string | null
  /** The visit was just cancelled (KIO-40): the start screen says so. */
  cancelledHint?: boolean
  /** First name of someone who only tried their new badge (KIO-37). */
  triedHint?: string | null
  /** The greeting's wall is up, in this colour: the fresh page takes it back
   * into the badge field. */
  wall?: string
  /** The person chose to throw the visit's edits away: don't store them. */
  discard?: boolean
}

/** What the start screen says after a reset. */
export type StartOverHints = Pick<
  StartOverDeps,
  "startedHint" | "cancelledHint" | "triedHint" | "wall" | "discard"
>

/** The fresh /checkin target of a reset, with the start screen's hints. */
export function startOverTarget(
  kiosk: boolean,
  { startedHint, cancelledHint, triedHint, wall }: StartOverHints = {},
): string {
  const parts: string[] = []
  if (kiosk) parts.push("kiosk")
  if (startedHint) parts.push(`started=${encodeURIComponent(startedHint)}`)
  if (cancelledHint) parts.push("cancelled")
  if (triedHint) parts.push(`tried=${encodeURIComponent(triedHint)}`)
  if (wall !== undefined) parts.push(`wall=${wall}`)
  return parts.length ? `/checkin?${parts.join("&")}` : "/checkin"
}

export async function runStartOver(deps: StartOverDeps): Promise<void> {
  // The next person's badge already wipes this session, for their page.
  if (isBadgeTakingOver()) return
  const { startedHint, cancelledHint, triedHint } = deps
  const target = startOverTarget(deps.kiosk, deps)
  announceReset({ startedHint, cancelledHint, triedHint }, target)
  // A Wallee terminal approval report still in flight must reach the server
  // as this session before it is wiped (#812).
  await flushTerminalReport()
  // A cancelled visit takes no edits any more, a discarded one needs none.
  if (!cancelledHint && !deps.discard) await saveEditsBeforeWipe()
  await wipeStep("signOut", deps.signOut)
  if (deps.bridgeAvailable) {
    await wipeStep("bridge.resetSession", deps.resetSession)
  }
  if (deps.bridgeAvailable) {
    await untilServerReachable({
      stillWanted: () => !isBadgeTakingOver(),
      handsOver: true,
    })
  }
  await tapsChecked()
  if (isBadgeTakingOver()) return
  pageIsReplaced()
  deps.reload(target)
}
