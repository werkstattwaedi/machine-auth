// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import { Link } from "@tanstack/react-router"
import { ArrowLeft } from "lucide-react"

interface PageHeaderProps {
  title: ReactNode
  backTo?: string
  backLabel?: string
  action?: ReactNode
}

export function PageHeader({ title, backTo, backLabel, action }: PageHeaderProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 mb-8">
      <div className="flex min-w-0 items-center gap-3">
        {backTo && (
          <Link
            to={backTo}
            className="text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="sr-only">{backLabel ?? "Zurück"}</span>
          </Link>
        )}
        <h1 className="min-w-0 text-2xl font-bold wrap-anywhere">
          <span className="decoration-cog-teal underline decoration-2 underline-offset-6">
            {title}
          </span>
        </h1>
      </div>
      {action && <div>{action}</div>}
    </div>
  )
}
