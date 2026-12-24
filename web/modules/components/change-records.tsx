// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What a prepared change does (ADR-0057), as the server worked it out: for the
 * changes by Claude, and for a price file that somebody uploads.
 */

import { ArrowRight } from "lucide-react"
import type { McpChangeItem, McpChangeRecord, McpTextPart } from "@oww/shared"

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

/** With more, a change is a list of records by their names. */
const MAX_IN_FULL = 3

/** What it is about, for the heading. */
export const namesOfRecords = (records: McpChangeRecord[]): string =>
  records.length > MAX_IN_FULL
    ? `${records.length} Einträge`
    : records.map((record) => record.title).join(", ")

export function ChangeEffects({ effects, problem }: Pick<McpChangeItem, "effects" | "problem">) {
  return (
    <>
      {effects.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {effects.map((effect, i) => (
            <li key={i}>
              <McpText parts={effect} />
            </li>
          ))}
        </ul>
      )}
      {problem && (
        <p role="alert" className="text-sm font-medium text-destructive">
          <McpText parts={problem} />
        </p>
      )}
    </>
  )
}

export function ChangeRecords({ records }: { records: McpChangeRecord[] }) {
  if (records.length > MAX_IN_FULL) return <RecordList records={records} />
  return records.map((record, i) => <Rows key={i} record={record} />)
}

function Rows({ record }: { record: McpChangeRecord }) {
  // What is deleted is gone as a whole; its values would only read as changes.
  if (record.kind === "delete") return null
  return (
    <dl className="space-y-2 text-sm">
      {record.rows.map((row, i) => (
        <div key={i} className="grid gap-x-4 sm:grid-cols-[9rem_1fr]">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="flex min-w-0 flex-wrap items-start gap-x-2 whitespace-pre-line wrap-anywhere">
            {record.kind === "update" && (
              <>
                <del className="min-w-0 text-muted-foreground">{row.before ?? "–"}</del>
                <ArrowRight className="mt-1 size-3.5 shrink-0" aria-label="neu" />
              </>
            )}
            <ins className="min-w-0 font-medium no-underline">{row.after ?? "–"}</ins>
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** What takes something away comes first: it is what must not be overlooked. */
const GROUPS: { title: string; has: (record: McpChangeRecord) => boolean }[] = [
  { title: "Gelöscht", has: ({ kind }) => kind === "delete" },
  { title: "Ausgeschaltet", has: ({ off }) => off === true },
  { title: "Geändert", has: ({ kind, off }) => kind === "update" && !off },
  { title: "Neu", has: ({ kind }) => kind === "create" },
]

function RecordList({ records }: { records: McpChangeRecord[] }) {
  return GROUPS.map(({ title, has }) => {
    const group = records.filter(has)
    if (group.length === 0) return null
    return (
      <details key={title} open className="text-sm">
        <summary className="cursor-pointer font-medium">
          {title} ({group.length})
        </summary>
        <ul className="mt-2 divide-y border-y">
          {group.map((record, i) => (
            <li key={i} className="grid gap-x-4 gap-y-1 py-2 sm:grid-cols-[16rem_1fr]">
              <span className="font-medium wrap-anywhere">{record.title}</span>
              <Short record={record} />
            </li>
          ))}
        </ul>
      </details>
    )
  })
}

function Short({ record: { kind, off, title, rows } }: { record: McpChangeRecord }) {
  // Its group has said it all.
  if (kind === "delete" || (off && rows.length === 1)) return null
  // The title has a new one's name and code already.
  const shown = kind === "create" ? rows.filter(({ after }) => !inTitle(after, title)) : rows
  return (
    <ul className="space-y-0.5">
      {shown.map((row, i) => (
        <li key={i} className="whitespace-pre-line wrap-anywhere">
          <span className="text-muted-foreground">{row.label}: </span>
          {kind === "update" && (
            <>
              <del className="text-muted-foreground">{row.before ?? "–"}</del>
              <ArrowRight className="mx-1 inline size-3.5" aria-label="neu" />
            </>
          )}
          <ins className="font-medium no-underline">{row.after ?? "–"}</ins>
        </li>
      ))}
    </ul>
  )
}

/** As a whole word, or "Ja" would hide in "Jatoba". */
const inTitle = (value: string | null, title: string) =>
  value !== null && ` ${title} `.includes(` ${value} `)
