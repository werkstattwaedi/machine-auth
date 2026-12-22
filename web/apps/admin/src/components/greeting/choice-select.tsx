// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@modules/components/ui/select"
import { cn } from "@modules/lib/utils"

export interface Choice<V extends string | number> {
  value: V
  label: string
}

/** Radix knows no empty value, hence a stand-in for "none of these". */
const NONE = "__none"

/** The shared Select for a plain list of choices, typed by their values. */
export function ChoiceSelect<V extends string | number>({
  value,
  choices,
  onChange,
  id,
  label,
  none,
  invalid,
  className,
}: {
  value: V | null
  choices: readonly Choice<V>[]
  onChange: (value: V) => void
  id?: string
  /** For a select without a visible label. */
  label?: string
  /** Label and handler of the choice "none of these". */
  none?: { label: string; onChoose: () => void }
  invalid?: boolean
  className?: string
}) {
  return (
    <Select
      value={value === null ? (none ? NONE : "") : String(value)}
      onValueChange={(next) => {
        const choice = choices.find((c) => String(c.value) === next)
        if (choice) onChange(choice.value)
        else if (next === NONE) none?.onChoose()
      }}
    >
      <SelectTrigger
        id={id}
        aria-label={label}
        aria-invalid={invalid}
        className={cn("min-w-0 bg-background *:data-[slot=select-value]:truncate", className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {none && <SelectItem value={NONE}>{none.label}</SelectItem>}
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={String(choice.value)}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
