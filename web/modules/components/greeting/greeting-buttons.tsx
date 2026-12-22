// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { ArrowRight, Check } from "lucide-react"
import type { KioskGreeting } from "@oww/shared"
import { cn } from "@modules/lib/utils"
import "./greeting-stage.css"

/** Which buttons a greeting has follows from the situation, never from the
 * rule's content (KIO-37). A first badge has two, without `toVisit`. */
export function greetingButtonLabels(
  countdownSeconds: KioskGreeting["countdownSeconds"],
): { cancel: string; toVisit?: string; start: string } {
  return countdownSeconds === null
    ? { cancel: "Nur ausprobiert", start: "Besuch jetzt starten" }
    : {
        cancel: "Abbrechen",
        toVisit: "Zu meinem Besuch",
        start: "Besuch starten",
      }
}

/** Look of the buttons in the stage's footer, for <Button>s and the preview. */
export function greetingButtonClass(variant: "cancel" | "toVisit" | "start"): string {
  return cn(
    "gst-button inline-flex items-center justify-center whitespace-nowrap transition-colors",
    variant === "start"
      ? // Full strength while the start is under way: the filled button is its sign.
        "bg-cog-teal text-white hover:bg-cog-teal-dark disabled:opacity-100"
      : "border border-cog-teal bg-white text-cog-teal-dark hover:bg-cog-teal-light hover:text-cog-teal-dark",
    // Alone on the left, like «Besuch stornieren» on the Besuch step.
    variant === "cancel" && "mr-auto",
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
export function ToVisitLabel() {
  return (
    <span className="gst-button-label">
      {greetingButtonLabels(5).toVisit}
      <ArrowRight aria-hidden />
    </span>
  )
}

/** The footer as a picture, for the editor's preview. */
export function GreetingButtonsPreview({
  countdownSeconds,
}: Pick<KioskGreeting, "countdownSeconds">) {
  const { cancel, toVisit } = greetingButtonLabels(countdownSeconds)
  return (
    <>
      <span className={greetingButtonClass("cancel")}>{cancel}</span>
      {toVisit && (
        <span className={greetingButtonClass("toVisit")}>
          <ToVisitLabel />
        </span>
      )}
      <span className={greetingButtonClass("start")}>
        <StartLabel countdownSeconds={countdownSeconds} />
      </span>
    </>
  )
}
