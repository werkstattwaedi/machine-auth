// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { ArrowRight, Check } from "lucide-react"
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

type LabelProps = Pick<KioskGreeting, "countdownSeconds">

/** The buttons' contents, with the icons they have on the Besuch step. */
export function StartLabel({ countdownSeconds }: LabelProps) {
  return (
    <span className="gst-button-label">
      <Check aria-hidden />
      {greetingButtonLabels(countdownSeconds).start}
    </span>
  )
}
export function SecondaryLabel({ countdownSeconds }: LabelProps) {
  return (
    <span className="gst-button-label">
      {greetingButtonLabels(countdownSeconds).secondary}
      {countdownSeconds !== null && <ArrowRight aria-hidden />}
    </span>
  )
}

/** The footer as a picture, for the editor's preview. */
export function GreetingButtonsPreview({
  countdownSeconds,
}: Pick<KioskGreeting, "countdownSeconds">) {
  return (
    <>
      <span className={greetingButtonClass("secondary")}>
        <SecondaryLabel countdownSeconds={countdownSeconds} />
      </span>
      <span className={greetingButtonClass("start")}>
        <StartLabel countdownSeconds={countdownSeconds} />
      </span>
    </>
  )
}
