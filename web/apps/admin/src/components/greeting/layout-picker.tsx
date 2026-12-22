// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { GREETING_LAYOUTS, type GreetingLayoutId } from "@oww/shared"
import { cn } from "@modules/lib/utils"

const TITLE = "#515c5d"
const LINE = "#9ebac0"
const PICTURE = "#4dbdc6"

/** Thumbnails of the layouts, drawn in a 128x72 screen. */
const SKETCHES: Record<GreetingLayoutId, ReactNode> = {
  standard: (
    <>
      <rect x="12" y="24" width="50" height="9" rx="2" fill={TITLE} />
      <rect x="12" y="38" width="36" height="5" rx="2" fill={LINE} />
      <rect x="82" y="18" width="34" height="42" rx="4" fill={PICTURE} />
    </>
  ),
  wimpel: (
    <>
      <path
        d="M2 3l8 0-4 9zM18 7l8 1-5 8zM34 9l8 0-4 9zM51 9l8-1-3 9zM68 5l8-2-3 9zM84 5l8 2-5 8zM101 9l8 0-4 9zM117 8l8-1-3 9z"
        fill="#e77676"
      />
      <rect x="12" y="30" width="50" height="9" rx="2" fill={TITLE} />
      <rect x="12" y="43" width="36" height="4" rx="2" fill={LINE} />
      <rect x="82" y="22" width="34" height="38" rx="4" fill={PICTURE} />
    </>
  ),
  steps: (
    <>
      <rect x="12" y="13" width="50" height="9" rx="2" fill={TITLE} />
      <rect x="12" y="26" width="30" height="4" rx="2" fill={LINE} />
      <rect x="86" y="7" width="26" height="28" rx="4" fill={PICTURE} />
      <g fill="#fff" stroke={LINE}>
        <rect x="12" y="42" width="32" height="26" rx="3" />
        <rect x="48" y="42" width="32" height="26" rx="3" />
        <rect x="84" y="42" width="32" height="26" rx="3" />
      </g>
    </>
  ),
}

export function LayoutPicker({
  value,
  tint,
  onChange,
}: {
  /** Nothing is pressed for a layout this build doesn't know. */
  value: string
  tint: string
  onChange: (layout: GreetingLayoutId) => void
}) {
  return (
    <div className="grid grid-cols-3 gap-2" role="group" aria-label="Layout">
      {(Object.keys(GREETING_LAYOUTS) as GreetingLayoutId[]).map((id) => (
        <button
          key={id}
          type="button"
          aria-pressed={value === id}
          onClick={() => onChange(id)}
          className={cn(
            "grid gap-1.5 rounded-lg border bg-background p-1.5 pb-2 text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
            value === id && "border-cog-teal-dark ring-1 ring-cog-teal-dark",
          )}
        >
          <svg viewBox="0 0 128 72" aria-hidden="true" className="w-full rounded border">
            <rect width="128" height="72" fill="#fff" />
            <rect width="128" height="56" fill={tint} />
            {SKETCHES[id]}
          </svg>
          {GREETING_LAYOUTS[id].label}
        </button>
      ))}
    </div>
  )
}
