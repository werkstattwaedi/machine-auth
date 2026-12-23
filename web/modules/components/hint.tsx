// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Help lives in tooltips, not in text on the page, and something that can't
// be used stays visible and says why. A `disabled` button gets neither hover
// nor focus, hence `aria-disabled` here.

import { useState, type ComponentProps, type ReactNode } from "react"
import { Button } from "@modules/components/ui/button"
import { Switch } from "@modules/components/ui/switch"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@modules/components/ui/tooltip"
import { cn } from "@modules/lib/utils"

/** Tooltip around one focusable element; without `text` just the element. */
export function WithHint({
  text,
  children,
}: {
  text: string | null | undefined
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <TooltipProvider>
      {/* Always the same tree: the button must not remount (and lose the
          focus) when its reason comes or goes. */}
      <Tooltip open={open && !!text} onOpenChange={setOpen}>
        <TooltipTrigger
          asChild
          // Radix closes on a press and never opens on a touch, but pressing
          // an unavailable button is exactly when someone wants the reason.
          onClick={(event) => {
            if (!text) return
            event.preventDefault()
            setOpen(true)
          }}
        >
          {children}
        </TooltipTrigger>
        <TooltipContent sideOffset={4} className="max-w-[270px]">
          {text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/** A word on the page that explains itself in a tooltip. */
export function HintText({
  text,
  className,
  children,
  ...props
}: { text: string } & ComponentProps<"span">) {
  return (
    <WithHint text={text}>
      <span
        tabIndex={0}
        className={cn(
          "rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
          className,
        )}
        {...props}
      >
        {children}
      </span>
    </WithHint>
  )
}

const UNAVAILABLE = "cursor-not-allowed opacity-50"

/** Button that can be unavailable for a reason. */
export function ActionButton({
  unavailable,
  onClick,
  className,
  ...props
}: {
  /** Why it can't be pressed right now, or null. */
  unavailable?: string | null
} & ComponentProps<typeof Button>) {
  return (
    <WithHint text={unavailable}>
      <Button
        type="button"
        {...props}
        aria-disabled={unavailable ? true : undefined}
        className={cn(className, unavailable && UNAVAILABLE)}
        onClick={unavailable ? undefined : onClick}
      />
    </WithHint>
  )
}

/** Switch that can be unavailable for a reason. */
export function ActionSwitch({
  unavailable,
  onCheckedChange,
  className,
  ...props
}: { unavailable?: string | null } & ComponentProps<typeof Switch>) {
  return (
    <WithHint text={unavailable}>
      {/* The tooltip marks its trigger with its own data-state, which would
          replace the one the switch draws itself by. */}
      <span className="inline-flex">
        <Switch
          {...props}
          aria-disabled={unavailable ? true : undefined}
          aria-description={unavailable ?? undefined}
          // Teal like in the agreed design: "on" is a state here, not the
          // page's main action.
          className={cn(
            "data-[state=checked]:bg-cog-teal-dark",
            className,
            unavailable && UNAVAILABLE,
          )}
          onCheckedChange={unavailable ? undefined : onCheckedChange}
        />
      </span>
    </WithHint>
  )
}
