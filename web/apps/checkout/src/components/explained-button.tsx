// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useId, useState } from "react"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@modules/components/ui/tooltip"

interface ExplainedButtonProps extends React.ComponentProps<"button"> {
  /** Why it can't be pressed right now; null when it can. */
  blockedReason: string | null
  align?: "start" | "end"
}

/** A button that, when it can't be pressed, says why in a tooltip. */
export function ExplainedButton({
  blockedReason,
  align = "start",
  onClick,
  children,
  ...props
}: ExplainedButtonProps) {
  const [reasonOpen, setReasonOpen] = useState(false)
  const reasonId = useId()
  if (blockedReason === null) {
    return (
      <button type="button" {...props} onClick={onClick}>
        {children}
      </button>
    )
  }
  return (
    <TooltipProvider>
      <Tooltip open={reasonOpen} onOpenChange={setReasonOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            {...props}
            // Not `disabled`: such a button gets neither hover nor focus nor
            // tap, and the reason could never be read.
            aria-disabled
            aria-describedby={reasonId}
            // Radix ignores touch and closes a tooltip on press; keeping its
            // press handling out and opening on click makes a tap (and Enter)
            // show it.
            onPointerDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.preventDefault()
              setReasonOpen(true)
            }}
          >
            {children}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" align={align} sideOffset={6} className="max-w-[280px]">
          {blockedReason}
        </TooltipContent>
      </Tooltip>
      <span id={reasonId} className="sr-only">
        {blockedReason}
      </span>
    </TooltipProvider>
  )
}
