// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useLayoutEffect, useRef } from "react"
import {
  GREETING_LAYOUTS,
  greetingTitleLength,
  type GreetingProblem,
  type GreetingText,
} from "@oww/shared"
import { Trash2 } from "lucide-react"
import { Input } from "@modules/components/ui/input"
import { Label } from "@modules/components/ui/label"
import { Textarea } from "@modules/components/ui/textarea"
import { cn } from "@modules/lib/utils"
import { ActionButton, HintText } from "@modules/components/hint"
import {
  SHOWN_NAME,
  SHOWN_NUMBER,
  isLayout,
  storePlaceholders,
  tilesOf,
} from "@/lib/greeting-draft"

type FieldElement = HTMLInputElement | HTMLTextAreaElement

/** One text of a rule: the fields of its layout's slots. */
export function TextEditor({
  index,
  text,
  layout,
  problems,
  selected,
  onSelect,
  onChange,
  onRemove,
}: {
  index: number
  text: GreetingText
  layout: string
  /** Of the whole rule. */
  problems: readonly GreetingProblem[]
  /** Shown in the preview. */
  selected: boolean
  onSelect: () => void
  onChange: (text: GreetingText) => void
  /** Absent for the only text. */
  onRemove?: () => void
}) {
  const id = `greeting-text-${index}`
  const problemOf = (field: string) =>
    problems.find((p) => p.path === `texts.${index}.${field}`)?.message
  const { titleMax, tiles: hasTiles } = isLayout(layout)
    ? GREETING_LAYOUTS[layout]
    : { titleMax: null, tiles: text.tiles !== undefined }
  const titleLength = greetingTitleLength(storePlaceholders(text.title))
  const tooLong = titleMax !== null && titleLength > titleMax

  // Where a placeholder button inserts: the field last typed in.
  const title = useRef<HTMLInputElement>(null)
  const lastField = useRef<FieldElement | null>(null)
  const caret = useRef<{ field: FieldElement; at: number } | null>(null)
  useLayoutEffect(() => {
    if (!caret.current) return
    const { field, at } = caret.current
    caret.current = null
    field.focus()
    field.setSelectionRange(at, at)
  })

  const setTile = (i: number, change: { heading?: string; text?: string }) =>
    onChange({
      ...text,
      tiles: tilesOf(text).map((tile, j) => (j === i ? { ...tile, ...change } : tile)),
    })

  const setField = (name: string, value: string) => {
    const [field, tile] = name.split(".")
    if (field === "title") onChange({ ...text, title: value })
    else if (field === "line") onChange({ ...text, line: value })
    else setTile(Number(tile), field === "heading" ? { heading: value } : { text: value })
  }

  const insert = (placeholder: string) => {
    // The field of a layout that has since been changed is gone.
    const field = lastField.current?.isConnected ? lastField.current : title.current
    if (!field) return
    const start = field.selectionStart ?? field.value.length
    const end = field.selectionEnd ?? start
    caret.current = { field, at: start + placeholder.length }
    setField(
      field.dataset.field!,
      field.value.slice(0, start) + placeholder + field.value.slice(end),
    )
  }

  const field = (name: string, value: string) => ({
    "data-field": name,
    value,
    onChange: (e: { target: FieldElement }) => setField(name, e.target.value),
  })

  return (
    <div
      role="group"
      aria-label={`Text ${index + 1}`}
      onFocusCapture={(e) => {
        onSelect()
        const target = e.target as HTMLElement
        if (target.dataset.field) lastField.current = target as FieldElement
      }}
      onClick={onSelect}
      className={cn(
        "grid gap-2.5 rounded-lg border p-3",
        selected && "border-cog-teal-dark ring-1 ring-cog-teal-dark",
      )}
    >
      <div className="grid gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`${id}-title`}>Titel</Label>
          <HintText
            text={
              text.title.includes(SHOWN_NUMBER) ? "Ohne Vorname und Anzahl" : "Ohne Vorname"
            }
            className={cn(
              "text-[13px] tabular-nums",
              tooLong ? "font-semibold text-destructive" : "text-muted-foreground",
            )}
          >
            {titleLength}
            {titleMax !== null && ` / ${titleMax}`}
          </HintText>
        </div>
        <Input
          id={`${id}-title`}
          ref={title}
          aria-invalid={!!problemOf("title")}
          {...field("title", text.title)}
        />
        {/* The counter in red says "too long" already. */}
        {!tooLong && <Problem message={problemOf("title")} />}
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-line`}>Zeile</Label>
        <Input
          id={`${id}-line`}
          aria-invalid={!!problemOf("line")}
          {...field("line", text.line)}
        />
        <Problem message={problemOf("line")} />
      </div>
      {hasTiles && (
        <div className="grid gap-2 sm:grid-cols-3">
          {tilesOf(text).map((tile, i) => (
            <div key={i} className="grid min-w-0 content-start gap-1.5">
              <Input
                aria-label={`Feld ${i + 1}, Titel`}
                aria-invalid={!!problemOf(`tiles.${i}.heading`)}
                {...field(`heading.${i}`, tile.heading)}
              />
              <Textarea
                rows={5}
                aria-label={`Feld ${i + 1}, Text`}
                aria-invalid={!!problemOf(`tiles.${i}.text`)}
                className="min-h-32"
                {...field(`text.${i}`, tile.text)}
              />
              <Problem
                message={problemOf(`tiles.${i}.heading`) ?? problemOf(`tiles.${i}.text`)}
              />
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between">
        <div className="flex gap-1.5">
          {[SHOWN_NAME, SHOWN_NUMBER].map((placeholder) => (
            <button
              key={placeholder}
              type="button"
              className="rounded border border-dashed border-muted-foreground/60 px-2 py-0.5 text-[13px] outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={() => insert(placeholder)}
            >
              {placeholder.slice(1, -1)}
            </button>
          ))}
        </div>
        <ActionButton
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          aria-label="Text löschen"
          unavailable={onRemove ? null : "Ein Gruss braucht mindestens einen Text"}
          onClick={(e) => {
            // The card itself would select the text that has just gone.
            e.stopPropagation()
            onRemove?.()
          }}
        >
          <Trash2 />
        </ActionButton>
      </div>
    </div>
  )
}

function Problem({ message }: { message: string | undefined }) {
  return message ? <p className="text-[13px] text-destructive">{message}</p> : null
}
