// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Tab bar of a workspace whose surfaces are separate, deep-linkable routes.

import { Link, useLocation, type LinkProps } from "@tanstack/react-router"
import type { LucideIcon } from "lucide-react"

export interface SectionTab {
  to: NonNullable<LinkProps["to"]>
  label: string
  icon: LucideIcon
  /** Active on exactly this path only, not on the ones below it. */
  exact?: boolean
}

export function SectionTabs({ tabs }: { tabs: readonly SectionTab[] }) {
  const { pathname } = useLocation()
  return (
    <div className="inline-flex h-9 max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-muted p-1">
      {tabs.map(({ to, label, icon: Icon, exact }) => {
        const active = exact
          ? pathname === to || pathname === `${to}/`
          : pathname.startsWith(to)
        return (
          <Link
            key={to}
            to={to}
            className={
              "inline-flex h-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm sm:px-3.5 font-medium transition-colors " +
              (active
                ? "bg-background text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground")
            }
          >
            {/* On a phone the labels alone just fit. */}
            <Icon className="hidden h-3.5 w-3.5 sm:block" />
            {label}
          </Link>
        )
      })}
    </div>
  )
}
