// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { KioskGreeting } from "@oww/shared"
import { ChevronDown } from "lucide-react"
import { GreetingButtonsPreview } from "@modules/components/greeting/greeting-buttons"
import { GreetingStage } from "@modules/components/greeting/greeting-stage"
import { ScaledStage } from "@modules/components/greeting/scaled-stage"
import { Avatar } from "@modules/components/ui/avatar"

/** The greeting exactly as the kiosk shows it, shrunk to the column. */
export function KioskPreview({
  greeting,
  person,
}: {
  greeting: KioskGreeting
  /** Full name in the account menu. */
  person: string
}) {
  return (
    <ScaledStage className="rounded-lg border">
      <GreetingStage
        greeting={greeting}
        menu={
          // A picture of the account menu; the stage is inert, a real one
          // would only bring its state along.
          <span className="inline-flex h-11 items-center gap-2.5 rounded-full border bg-background pr-2.5 pl-3.5 text-sm font-medium">
            <span className="max-w-[240px] truncate">{person}</span>
            <Avatar name={person} size="sm" className="size-[30px]" />
            <ChevronDown className="size-4 text-muted-foreground" />
          </span>
        }
        footer={<GreetingButtonsPreview countdownSeconds={greeting.countdownSeconds} />}
      />
    </ScaledStage>
  )
}
