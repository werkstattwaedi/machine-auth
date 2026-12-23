// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { Eye, Image, List, Settings } from "lucide-react"
import { PageHeader } from "@modules/components/page-header"
import { SectionTabs, type SectionTab } from "@/components/admin/section-tabs"

const TABS: readonly SectionTab[] = [
  { to: "/greetings", label: "Grüsse", icon: List, exact: true },
  { to: "/greetings/pictures", label: "Bilder", icon: Image },
  { to: "/greetings/preview", label: "Vorschau", icon: Eye },
  { to: "/greetings/settings", label: "Einstellungen", icon: Settings },
]

/** Header and tabs shared by the four surfaces of «Grüsse». */
export function GreetingsPage({
  action,
  children,
}: {
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <div>
      {/* As high as with a button, so that the tabs keep still between pages. */}
      <PageHeader title="Grüsse" action={action ?? <div className="h-9" />} />
      <div className="space-y-4">
        <SectionTabs tabs={TABS} />
        {children}
      </div>
    </div>
  )
}
