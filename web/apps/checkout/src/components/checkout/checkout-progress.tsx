// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { Check } from "lucide-react"
import { cn } from "@modules/lib/utils"

const STEPS = [
  { label: "Besuch" },
  { label: "Material" },
  { label: "Check Out" },
  { label: "Bezahlen" },
]

interface CheckoutProgressProps {
  currentStep: number // 0-based
  /** Per step, whether it can be opened from here (`reachableSteps`). */
  reachable?: readonly boolean[]
  onSelect?: (step: number) => void
}

export function CheckoutProgress({
  currentStep,
  reachable = [],
  onSelect,
}: CheckoutProgressProps) {
  return (
    <nav aria-label="Schritte" className="mb-10">
      <div className="flex gap-1.5 sm:gap-2">
        {STEPS.map((step, i) => {
          const done = i < currentStep
          const current = i === currentStep
          const active = done || current
          return (
            <button
              key={i}
              type="button"
              disabled={!reachable[i]}
              onClick={() => onSelect?.(i)}
              className="group flex-1 flex flex-col text-left outline-none enabled:cursor-pointer"
              aria-current={current ? "step" : undefined}
            >
              <span
                className={cn(
                  "block w-full h-[3px] mb-2.5 rounded-full transition-colors",
                  active ? "bg-cog-teal" : "bg-[#d8d8d8]",
                )}
              />
              <span className="flex items-start gap-2 sm:gap-2.5">
                <span
                  aria-hidden
                  className={cn(
                    "mt-0.5 flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold leading-none text-white shrink-0",
                    active ? "bg-cog-teal" : "bg-[#c9c9c9]",
                  )}
                >
                  {done ? <Check className="h-3 w-3" strokeWidth={3} /> : i + 1}
                </span>
                <span
                  className={cn(
                    // The underline is the only sign that a step can be
                    // opened: at rest the indicator stays a plain indicator.
                    "text-xs sm:text-sm leading-tight decoration-cog-teal decoration-2 underline-offset-4 group-enabled:group-hover:underline group-enabled:group-focus-visible:underline",
                    current
                      ? "font-semibold text-foreground"
                      : done
                        ? "text-foreground"
                        : "text-muted-foreground",
                  )}
                >
                  {step.label}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </nav>
  )
}
