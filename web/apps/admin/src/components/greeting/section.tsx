// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { Card } from "@modules/components/ui/card"

/** Card with a heading, the building block of the greeting forms. */
export function Section({
  title,
  action,
  children,
}: {
  title?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <Card className="gap-3.5 px-5 py-5">
      {title && (
        <div className="flex min-h-8 items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">{title}</h2>
          {action}
        </div>
      )}
      {children}
    </Card>
  )
}
