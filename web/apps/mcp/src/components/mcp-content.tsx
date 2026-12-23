// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Shows real values from our server next to words by Claude (ADR-0055).
 * Everything is written as text and nothing is parsed. Claude's HTML has its
 * own place, page-frame.tsx.
 */

import type { ReactNode } from "react"
import { CircleCheck } from "lucide-react"
import type { McpTable, McpTextPart } from "@oww/shared"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@modules/components/ui/table"
import { cn } from "@modules/lib/utils"

/** Our own values stand out, so an invented name does not pass for one. */
export function McpText({ parts }: { parts: McpTextPart[] }) {
  return parts.map((part, i) =>
    part.real ? (
      <bdi key={i} className="rounded-[3px] bg-cog-teal-light px-0.5 font-medium">
        {part.text}
      </bdi>
    ) : (
      <bdi key={i}>{part.text}</bdi>
    ),
  )
}

/** Stays on the page: what happens next, happens in another window. */
export function BackToClaude({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="mb-3 flex items-start gap-3 rounded-md bg-cog-teal-light p-3 text-sm"
    >
      <CircleCheck className="mt-0.5 size-4 shrink-0 text-cog-teal-dark" aria-hidden />
      <p>
        <span className="font-bold">Wechsle zurück zu Claude.</span> {children}
      </p>
    </div>
  )
}

export function McpTableView({ table }: { table: McpTable }) {
  return (
    <div className="space-y-3">
      {table.rows.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">Keine Einträge</p>
      ) : (
        <Rows table={table} />
      )}
      {/* Also without a row: the server may have stopped before the first hit. */}
      {table.truncated && (
        <p className="text-sm font-medium">Unvollständig: Es gibt mehr Einträge.</p>
      )}
    </div>
  )
}

function Rows({ table }: { table: McpTable }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {table.columns.map((column, i) => (
            <TableHead key={i} className={cn(column.align === "right" && "text-right")}>
              {column.label}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {table.rows.map((row, r) => (
          <TableRow key={r}>
            {table.columns.map((column, c) => (
              <TableCell
                key={c}
                className={cn(
                  "max-w-md whitespace-pre-wrap wrap-break-word",
                  column.align === "right" && "text-right tabular-nums",
                )}
              >
                {row[c]?.length ? <McpText parts={row[c]} /> : "–"}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
