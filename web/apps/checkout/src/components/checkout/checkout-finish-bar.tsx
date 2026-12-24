// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The bottom bar once the checkout closed (issue #750), per device:
 *  - kiosk: "Fertig" fills over 8 s, then hands the terminal to the next
 *    person (KIO-8). While held (the QR slip was unfolded — someone is
 *    scanning it; a TWINT payment still runs in the overlay) "Fertig"
 *    waits for a tap instead;
 *  - own device: nothing left to do, so a line saying the window can be
 *    closed; signed in also "Mein Konto", for whoever wants to go on.
 */

import { toastsAboveFooter } from "@modules/lib/toast-clearance"
import { cn } from "@modules/lib/utils"
import { AutoActionButton } from "./auto-action-button"

// 8 s: the person already paid and is leaving — the terminal should free
// itself quickly for the next visitor.
export const KIOSK_FINISH_MS = 8_000

interface CheckoutFinishBarProps {
  kiosk: boolean
  signedIn: boolean
  /** The kiosk waits for a tap instead of counting down. */
  holdCountdown: boolean
  /** False while the outcome is unknown: nobody is told they are done. */
  done?: boolean
  /** Kiosk: hands it to the next person. Own device: opens the account. */
  onFinish: () => void
}

export function CheckoutFinishBar({
  kiosk,
  signedIn,
  holdCountdown,
  done = true,
  onFinish,
}: CheckoutFinishBarProps) {
  return (
    <div ref={toastsAboveFooter} className="sticky bottom-0 -mx-4 sm:-mx-6 px-4 sm:px-6 py-3 bg-background border-t border-border flex gap-3 justify-end items-center min-h-[57px]">
      {kiosk ? (
        holdCountdown ? (
          <FinishButton onClick={onFinish} />
        ) : (
          <AutoActionButton standalone durationMs={KIOSK_FINISH_MS} onAction={onFinish}>
            Fertig
          </AutoActionButton>
        )
      ) : (
        <>
          {done && (
            <p className="text-sm text-muted-foreground">
              Du kannst dieses Fenster jetzt schliessen.
            </p>
          )}
          {signedIn && (
            <button
              type="button"
              onClick={onFinish}
              className={cn(
                BUTTON,
                "text-cog-teal border border-cog-teal bg-white hover:bg-cog-teal-light",
              )}
            >
              Mein Konto
            </button>
          )}
        </>
      )}
    </div>
  )
}

const BUTTON =
  "inline-flex shrink-0 items-center gap-2 px-5 py-2 text-sm font-bold rounded-[3px] transition-colors"

function FinishButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(BUTTON, "text-white bg-cog-teal hover:bg-cog-teal-dark")}
    >
      Fertig
    </button>
  )
}
