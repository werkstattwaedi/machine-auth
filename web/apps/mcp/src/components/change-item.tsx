// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** One operation of a change: what is different afterwards, and what it leads to. */

import { useId, useState } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import {
  fillGreetingIllustration,
  type McpChangeItem,
  type McpChangePreview,
} from "@oww/shared"
import { ChangeEffects, ChangeRecords, namesOfRecords } from "@modules/components/change-records"
import { KioskPreview } from "@modules/components/greeting/kiosk-preview"
import { Button } from "@modules/components/ui/button"
import { Card, CardContent } from "@modules/components/ui/card"
import { Checkbox } from "@modules/components/ui/checkbox"
import { toKioskGreeting } from "@modules/lib/kiosk-greeting"
import { cn } from "@modules/lib/utils"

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
  const details = item.recordsAreDetails && item.records.length > 0
  const names = details ? "" : namesOfRecords(item.records)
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
            {!details && <ChangeRecords records={item.records} />}
            <ChangeEffects effects={item.effects} problem={item.problem} />
            {details && (
              <details className="text-sm">
                <summary className="cursor-pointer text-muted-foreground">Einzelheiten</summary>
                <div className="mt-2 space-y-4">
                  <ChangeRecords records={item.records} />
                </div>
              </details>
            )}
          </div>
          {item.preview && <Preview preview={item.preview} />}
        </div>
      </CardContent>
    </Card>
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
