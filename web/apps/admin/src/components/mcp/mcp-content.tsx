// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Shows what a query or a saved view returns (ADR-0055). Everything is
 * written as text and nothing is parsed, so words that come from Claude or
 * from our own data can't turn into a link, an image or markup. Keep it that
 * way: such a page could send the real names elsewhere.
 */

import type { McpTable, McpTextPart, McpViewBlock } from "@oww/shared"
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

const TEXT = "whitespace-pre-wrap wrap-anywhere"

export function McpBlocks({ blocks }: { blocks: McpViewBlock[] }) {
  return (
    <div className="space-y-4">
      {blocks.map((block, i) => {
        switch (block.kind) {
          case "heading":
            return (
              <h2 key={i} className={cn("pt-2 first:pt-0 font-heading text-lg font-bold", TEXT)}>
                <McpText parts={block.text} />
              </h2>
            )
          case "paragraph":
            return (
              <p key={i} className={cn("max-w-prose text-sm", TEXT)}>
                <McpText parts={block.text} />
              </p>
            )
          case "list":
            return (
              <ul key={i} className="max-w-prose list-disc space-y-1 pl-5 text-sm">
                {block.items.map((item, j) => (
                  <li key={j} className={TEXT}>
                    <McpText parts={item} />
                  </li>
                ))}
              </ul>
            )
          case "table":
            return <McpTableView key={i} table={block.table} />
        }
      })}
    </div>
  )
}
