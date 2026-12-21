// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { KioskGreeting } from "@oww/shared"
import { cn } from "@modules/lib/utils"
import "./greeting-stage.css"

/** Which buttons a greeting has follows from the situation, never from the
 * rule's content (KIO-37). */
export function greetingButtonLabels(
  countdownSeconds: KioskGreeting["countdownSeconds"],
): { secondary: string; start: string } {
  return countdownSeconds === null
    ? { secondary: "Nur ausprobiert", start: "Besuch jetzt starten" }
    : { secondary: "Zu meinem Besuch", start: "Besuch starten" }
}

/** Look of the buttons in the stage's footer, for <Button>s and the preview. */
export function greetingButtonClass(variant: "start" | "secondary"): string {
  return cn(
    "gst-button inline-flex items-center justify-center whitespace-nowrap transition-colors",
    variant === "start"
      ? // Full strength while the start is under way: the filled button is its sign.
        "bg-cog-teal text-white hover:bg-cog-teal-dark disabled:opacity-100"
      : "border border-cog-teal bg-white text-cog-teal-dark hover:bg-cog-teal-light hover:text-cog-teal-dark",
  )
}

/** The footer as a picture, for the editor's preview. */
export function GreetingButtonsPreview({
  countdownSeconds,
}: Pick<KioskGreeting, "countdownSeconds">) {
  const labels = greetingButtonLabels(countdownSeconds)
  return (
    <>
      <span className={greetingButtonClass("secondary")}>{labels.secondary}</span>
      <span className={greetingButtonClass("start")}>{labels.start}</span>
    </>
  )
}
