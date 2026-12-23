// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// «Wann»: one row per condition of a greeting rule, read back as a sentence.
// The vocabulary is fixed in @oww/shared; a stored condition this build has
// no controls for stays in the rule, marked, until someone removes it.

import { useState, type ReactNode } from "react"
import {
  GREETING_CONDITION_LABELS,
  describeGreetingWhen,
  greetingConditionProblem,
  type GreetingDate,
  type GreetingWhen,
} from "@oww/shared"
import { Plus, X } from "lucide-react"
import { Button } from "@modules/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@modules/components/ui/dropdown-menu"
import { Input } from "@modules/components/ui/input"
import { cn } from "@modules/lib/utils"
import { WithHint } from "@modules/components/hint"
import {
  CONDITION_DEFAULTS,
  daysInMonth,
  isEditableCondition,
  parseDayNumbers,
  toggleWeekday,
  withDateKind,
  withMonthDay,
} from "@/lib/greeting-draft"
import { ChoiceSelect } from "./choice-select"
import { MONTHS, SITUATIONS, WEATHERS, WEEKDAYS, numbers, workshopChoices } from "./choices"

type ConditionKey = keyof GreetingWhen
type ConditionValue<K extends ConditionKey> = NonNullable<GreetingWhen[K]>

const KEYS = Object.keys(GREETING_CONDITION_LABELS) as ConditionKey[]

const CONTROLS: {
  [K in ConditionKey]-?: (props: {
    value: ConditionValue<K>
    onChange: (value: ConditionValue<K>) => void
  }) => ReactNode
} = {
  situation: ({ value, onChange }) => (
    <ChoiceSelect
      label="Anlass"
      className="flex-1"
      value={value}
      choices={SITUATIONS}
      onChange={onChange}
    />
  ),
  dayNumber: DayNumberControl,
  date: DateControl,
  weekday: ({ value, onChange }) => (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Wochentage">
      {WEEKDAYS.map((day) => {
        const on = value.includes(day.value)
        return (
          <button
            key={day.value}
            type="button"
            aria-label={day.label}
            aria-pressed={on}
            onClick={() => onChange(toggleWeekday(value, day.value))}
            className={cn(
              "size-9 rounded-md border text-sm font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
              value.length === 0 && "border-destructive",
              on
                ? "border-[#305d5f] bg-[#305d5f] text-white"
                : "bg-background hover:bg-accent",
            )}
          >
            {day.label.slice(0, 2)}
          </button>
        )
      })}
    </div>
  ),
  hour: HourControl,
  weather: ({ value, onChange }) => (
    <ChoiceSelect
      label="Wetter"
      className="flex-1"
      value={value}
      choices={WEATHERS}
      onChange={onChange}
    />
  ),
  topWorkshop: ({ value, onChange }) => (
    <ChoiceSelect
      label="Werkstatt"
      className="flex-1"
      value={value}
      choices={workshopChoices(value)}
      onChange={onChange}
    />
  ),
}

function HourControl({
  value,
  onChange,
}: {
  value: { from: number; to: number }
  onChange: (value: { from: number; to: number }) => void
}) {
  const invalid = greetingConditionProblem("hour", value) !== null
  return (
    <>
      <ChoiceSelect
        label="von"
        invalid={invalid}
        value={value.from}
        choices={numbers(0, 23, (h) => `${h} Uhr`)}
        onChange={(from) => onChange({ ...value, from })}
      />
      <span>bis</span>
      <ChoiceSelect
        label="bis"
        invalid={invalid}
        value={value.to}
        choices={numbers(1, 24, (h) => `${h} Uhr`)}
        onChange={(to) => onChange({ ...value, to })}
      />
    </>
  )
}

function DayNumberControl({
  value,
  onChange,
}: {
  value: number[]
  onChange: (value: number[]) => void
}) {
  // The text as typed: "10, " must not lose its comma under the cursor.
  const [text, setText] = useState(value.join(", "))
  return (
    <WithHint text="Mehrere Zahlen mit Komma trennen">
      <Input
        inputMode="numeric"
        aria-label="Besuchstage"
        aria-invalid={greetingConditionProblem("dayNumber", value) !== null}
        className="flex-1"
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          onChange(parseDayNumbers(e.target.value))
        }}
      />
    </WithHint>
  )
}

const DATE_KINDS: { value: GreetingDate["kind"]; label: string }[] = [
  { value: "day", label: "Am" },
  { value: "range", label: "Von bis" },
  { value: "nthWeekday", label: "Jeweils am" },
]

function DateControl({
  value,
  onChange,
}: {
  value: GreetingDate
  onChange: (value: GreetingDate) => void
}) {
  return (
    <>
      <ChoiceSelect
        label="Art"
        value={value.kind}
        choices={DATE_KINDS}
        onChange={(kind) => onChange(withDateKind(value, kind))}
      />
      {value.kind === "day" && (
        <MonthDayControl value={value.day} onChange={(day) => onChange({ ...value, day })} />
      )}
      {value.kind === "range" && (
        <>
          <MonthDayControl
            prefix="Von: "
            value={value.from}
            onChange={(from) => onChange({ ...value, from })}
          />
          <span>bis</span>
          <MonthDayControl
            prefix="Bis: "
            value={value.to}
            onChange={(to) => onChange({ ...value, to })}
          />
        </>
      )}
      {value.kind === "nthWeekday" && (
        <>
          <ChoiceSelect
            label="Der wievielte"
            value={value.nth}
            choices={numbers(1, 5, (n) => `${n}.`)}
            onChange={(nth) => onChange({ ...value, nth })}
          />
          <ChoiceSelect
            label="Wochentag"
            value={value.weekday}
            choices={WEEKDAYS}
            onChange={(weekday) => onChange({ ...value, weekday })}
          />
          <ChoiceSelect
            label="Monat"
            value={value.month}
            choices={MONTHS.map((m) => ({ ...m, label: `im ${m.label}` }))}
            onChange={(month) => onChange({ ...value, month })}
          />
        </>
      )}
    </>
  )
}

function MonthDayControl({
  value,
  onChange,
  prefix = "",
}: {
  value: string
  onChange: (value: string) => void
  /** Tells the two dates of a range apart for a screen reader. */
  prefix?: string
}) {
  const month = Number(value.slice(0, 2))
  return (
    <>
      <ChoiceSelect
        label={`${prefix}Tag`}
        value={Number(value.slice(3))}
        choices={numbers(1, daysInMonth(month), (d) => `${d}.`)}
        onChange={(day) => onChange(withMonthDay(value, { day }))}
      />
      <ChoiceSelect
        label={`${prefix}Monat`}
        value={month}
        choices={MONTHS}
        onChange={(next) => onChange(withMonthDay(value, { month: next }))}
      />
    </>
  )
}

export function ConditionBuilder({
  when,
  onChange,
}: {
  when: Record<string, unknown>
  onChange: (when: Record<string, unknown>) => void
}) {
  const present = [
    ...KEYS.filter((key) => key in when),
    ...Object.keys(when).filter((key) => !(KEYS as string[]).includes(key)),
  ]
  const free = KEYS.filter((key) => !(key in when))

  return (
    <>
      <p
        className="rounded-md bg-cog-teal-light px-3 py-2 wrap-anywhere"
        data-testid="greeting-when"
      >
        {describeGreetingWhen(when)}
      </p>
      {present.map((key) => {
        const label = GREETING_CONDITION_LABELS[key as ConditionKey] ?? key
        const problem = greetingConditionProblem(key, when[key])
        return (
          <div
            key={key}
            role="group"
            aria-label={label}
            className="grid grid-cols-[minmax(0,1fr)_2rem] items-start gap-x-2.5 gap-y-1 sm:grid-cols-[5.75rem_minmax(0,1fr)_2rem]"
          >
            <span className="truncate text-sm leading-9 font-medium">{label}</span>
            <div className="col-span-2 row-start-2 flex min-w-0 flex-wrap items-center gap-2 text-sm sm:col-span-1 sm:col-start-2 sm:row-start-1">
              {isEditableCondition(key, when[key]) ? (
                <>
                  <Control
                    conditionKey={key as ConditionKey}
                    value={when[key]}
                    onChange={(value) => onChange({ ...when, [key]: value })}
                  />
                  {problem && (
                    <p className="basis-full text-[13px] text-destructive">
                      {/* Its label stands beside it. */}
                      {problem.slice(problem.indexOf(": ") + 2)}
                    </p>
                  )}
                </>
              ) : (
                <span className="flex min-h-9 items-center text-destructive">{problem}</span>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="col-start-2 row-start-1 mt-0.5 text-muted-foreground sm:col-start-3"
              aria-label={`${label} entfernen`}
              onClick={() => {
                const rest = { ...when }
                delete rest[key]
                onChange(rest)
              }}
            >
              <X />
            </Button>
          </div>
        )
      })}
      {free.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" className="self-start">
              <Plus />
              Bedingung
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-52">
            {free.map((key) => (
              <DropdownMenuItem
                key={key}
                onSelect={() => onChange({ ...when, [key]: CONDITION_DEFAULTS[key] })}
              >
                {GREETING_CONDITION_LABELS[key]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  )
}

function Control({
  conditionKey,
  value,
  onChange,
}: {
  conditionKey: ConditionKey
  value: unknown
  onChange: (value: unknown) => void
}) {
  // `isEditableCondition` has checked that the value fits its key.
  const Fields = CONTROLS[conditionKey] as (props: {
    value: unknown
    onChange: (value: unknown) => void
  }) => ReactNode
  return <Fields value={value} onChange={onChange} />
}
