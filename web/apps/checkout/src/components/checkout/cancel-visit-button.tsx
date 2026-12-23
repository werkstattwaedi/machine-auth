// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { ExplainedButton } from "@/components/explained-button"
import { cn } from "@modules/lib/utils"
import { CANCEL_HAS_COSTS_REASON } from "./cancel-visit"

/**
 * "Besuch stornieren" on the running visit's Besuch step (CHK-57). Once
 * something is recorded it can't be pressed and says why (CHK-58).
 */
export function CancelVisitButton({
  recorded,
  reason = CANCEL_HAS_COSTS_REASON,
  onCancel,
  className,
}: {
  /** Whether the visit holds an item; null while that is still loading. */
  recorded: boolean | null
  reason?: string
  onCancel: () => void
  className: string
}) {
  const blocked = recorded === true
  return (
    <ExplainedButton
      data-testid="cancel-visit"
      // The phone shows the short label; the name says it in full.
      aria-label="Besuch stornieren"
      className={cn(
        className,
        blocked &&
          "cursor-not-allowed border-border text-muted-foreground hover:bg-white",
      )}
      blockedReason={blocked ? reason : null}
      disabled={recorded === null}
      onClick={onCancel}
    >
      <span className="sm:hidden">Stornieren</span>
      <span className="hidden sm:inline">Besuch stornieren</span>
    </ExplainedButton>
  )
}
