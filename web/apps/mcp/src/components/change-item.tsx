// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** One operation of a change: what is different afterwards, and what it leads to. */

import { useId, useState } from "react"
import { ArrowRight, ChevronLeft, ChevronRight } from "lucide-react"
import {
  fillGreetingIllustration,
  type McpChangeItem,
  type McpChangePreview,
  type McpChangeRecord,
} from "@oww/shared"
import { KioskPreview } from "@modules/components/greeting/kiosk-preview"
import { Button } from "@modules/components/ui/button"
import { Card, CardContent } from "@modules/components/ui/card"
import { Checkbox } from "@modules/components/ui/checkbox"
import { toKioskGreeting } from "@modules/lib/kiosk-greeting"
import { cn } from "@modules/lib/utils"
import { McpText } from "./mcp-content"

export function ChangeItem({
  item,
  selected,
  onToggle,
  disabled,
}: {
  item: McpChangeItem
  selected: boolean
  /** Without it there is nothing to choose. */
  onToggle?: (on: boolean) => void
  disabled: boolean
}) {
  const id = useId()
  const names = item.records.map((record) => record.title).join(", ")
  const heading = (
    <>
      <span className="text-muted-foreground">{item.label}</span>
      {names && <span className="font-bold"> {names}</span>}
    </>
  )
  return (
    <Card className={cn(!selected && "opacity-60")}>
      <CardContent className="space-y-4">
        <h2 className="flex items-start gap-3 font-heading text-base wrap-anywhere">
          {onToggle ? (
            <>
              <Checkbox
                id={id}
                className="mt-1"
                checked={selected}
                disabled={disabled}
                onCheckedChange={(on) => onToggle(on === true)}
              />
              <label htmlFor={id}>{heading}</label>
            </>
          ) : (
            <span>{heading}</span>
          )}
        </h2>
        <div className={cn("grid gap-6", item.preview && "lg:grid-cols-2")}>
          <div className="min-w-0 space-y-4">
            {item.records.map((record, i) => (
              <Rows key={i} record={record} />
            ))}
            {item.effects.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {item.effects.map((effect, i) => (
                  <li key={i}>
                    <McpText parts={effect} />
                  </li>
                ))}
              </ul>
            )}
            {item.problem && (
              <p role="alert" className="text-sm font-medium text-destructive">
                <McpText parts={item.problem} />
              </p>
            )}
          </div>
          {item.preview && <Preview preview={item.preview} />}
        </div>
      </CardContent>
    </Card>
  )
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

const SAMPLE = { name: "Lena", person: "Lena Muster" }

function Preview({ preview }: { preview: McpChangePreview }) {
  const [shown, setShown] = useState(0)
  if (preview.kind === "picture") {
    const svg = fillGreetingIllustration(preview.svg, { name: SAMPLE.name, n: 12 })
    return (
      <div className="rounded-lg border p-4" style={{ background: preview.tint }}>
        <img
          alt=""
          className="mx-auto max-h-64"
          src={`data:image/svg+xml,${encodeURIComponent(svg)}`}
        />
      </div>
    )
  }
  const { layout, texts, dayNumber, svg, tint } = preview
  const at = Math.min(shown, texts.length - 1)
  const step = (by: number) => setShown((at + by + texts.length) % texts.length)
  return (
    <div className="min-w-0 space-y-2">
      <KioskPreview
        person={SAMPLE.person}
        greeting={toKioskGreeting({
          layout,
          text: texts[at],
          illustration: svg === null ? undefined : { svg, tint },
          name: SAMPLE.name,
          n: dayNumber,
          howto: null,
          countdownSeconds: 5,
        })}
      />
      {texts.length > 1 && (
        <div className="flex items-center justify-center gap-2 text-sm tabular-nums">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Vorheriger Text"
            onClick={() => step(-1)}
          >
            <ChevronLeft />
          </Button>
          {at + 1} / {texts.length}
          <Button variant="ghost" size="icon" aria-label="Nächster Text" onClick={() => step(1)}>
            <ChevronRight />
          </Button>
        </div>
      )}
    </div>
  )
}
