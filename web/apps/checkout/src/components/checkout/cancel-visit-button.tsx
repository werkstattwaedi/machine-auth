// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useId, useState } from "react"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@modules/components/ui/tooltip"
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
  const [reasonOpen, setReasonOpen] = useState(false)
  const reasonId = useId()
  const blocked = recorded === true

  const button = (
    <button
      type="button"
      data-testid="cancel-visit"
      // The phone shows the short label; the name says it in full.
      aria-label="Besuch stornieren"
      className={cn(
        className,
        blocked &&
          "cursor-not-allowed border-border text-muted-foreground hover:bg-white",
      )}
      // Not `disabled` when blocked: such a button gets neither hover nor
      // focus nor tap, and the reason could never be read.
      aria-disabled={blocked || undefined}
      aria-describedby={blocked ? reasonId : undefined}
      disabled={recorded === null}
      // Radix ignores touch and closes a tooltip on press; keeping its press
      // handling out and opening on click makes a tap (and Enter) show it.
      onPointerDown={blocked ? (e) => e.preventDefault() : undefined}
      onClick={(e) => {
        if (!blocked) return onCancel()
        e.preventDefault()
        setReasonOpen(true)
      }}
    >
      <span className="sm:hidden">Stornieren</span>
      <span className="hidden sm:inline">Besuch stornieren</span>
    </button>
  )
  if (!blocked) return button
  return (
    <TooltipProvider>
      <Tooltip open={reasonOpen} onOpenChange={setReasonOpen}>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent
          side="top"
          align="start"
          sideOffset={6}
          className="max-w-[280px]"
        >
          {reason}
        </TooltipContent>
      </Tooltip>
      <span id={reasonId} className="sr-only">
        {reason}
      </span>
    </TooltipProvider>
  )
}
