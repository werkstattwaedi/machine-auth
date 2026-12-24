// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Vorschau — which greeting a made-up person gets at a made-up moment, and
// which other rules match too (ADM-26).

import { useId, type ReactNode } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import { describeGreetingWhen, greetingSettingsOrDefault } from "@oww/shared"
import { useDb } from "@modules/lib/firebase-context"
import { useDocument } from "@modules/lib/firestore"
import { greetingSettingsRef } from "@modules/lib/firestore-helpers"
import { Card } from "@modules/components/ui/card"
import { Input } from "@modules/components/ui/input"
import { Label } from "@modules/components/ui/label"
import { cn } from "@modules/lib/utils"
import { FilterPills } from "@/components/admin/filter-pills"
import { HintText } from "@modules/components/hint"
import { ChoiceSelect } from "@/components/greeting/choice-select"
import { SITUATIONS, WEATHERS, WORKSHOPS } from "@/components/greeting/choices"
import { useGreetingContent, type StoredRule } from "@/components/greeting/use-greeting-content"
import { GreetingThumb } from "@/components/greeting/greeting-thumb"
import { usePlayOnHover } from "@/components/greeting/use-play-on-hover"
import { GreetingsPage } from "@/components/greeting/greetings-page"
import { KioskPreview } from "@modules/components/greeting/kiosk-preview"
import { Section } from "@/components/greeting/section"
import { SAMPLE_NAME, sampleNumber } from "@/lib/greeting-draft"
import {
  PREVIEW_PRESETS,
  TOP_WORKSHOP_MIN_DAYS,
  presetInput,
  previewDays,
  previewGreeting,
  previewSituation,
  withSituation,
  type PreviewInput,
} from "@/lib/greeting-preview"
import { useRememberedState } from "@/lib/use-remembered-state"

export const Route = createFileRoute("/_authenticated/greetings/preview")({
  component: PreviewPage,
})

const NO_PRESET = "none"

function PreviewPage() {
  const db = useDb()
  const { rules, illustrations } = useGreetingContent()
  const { data: settings } = useDocument(greetingSettingsRef(db))
  const [{ input, preset }, setSim] = useRememberedState("greetings.preview", () => ({
    input: presetInput(0, new Date()),
    preset: "0",
  }))
  const change = (next: Partial<PreviewInput>) =>
    setSim({ input: { ...input, ...next }, preset: NO_PRESET })

  const { greeting, winner, matching } = previewGreeting(
    input,
    { name: SAMPLE_NAME, now: new Date() },
    { rules, illustrations, howto: greetingSettingsOrDefault(settings).howto },
  )
  const workshopKnown = previewDays(input) >= TOP_WORKSHOP_MIN_DAYS

  return (
    <GreetingsPage>
      <FilterPills
        options={PREVIEW_PRESETS.map(({ label }, i) => ({ value: String(i), label }))}
        value={preset}
        onChange={(value) =>
          setSim({ input: presetInput(Number(value), new Date()), preset: value })
        }
      />
      <div className="grid items-start gap-6 min-[69rem]:grid-cols-[minmax(0,340px)_minmax(0,1fr)]">
        <Section>
          <div className="grid gap-3.5 sm:grid-cols-2">
            <Field label="Datum">
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  max="9999-12-31"
                  value={input.date}
                  onChange={(e) => change({ date: e.target.value })}
                />
              )}
            </Field>
            <Field label="Uhrzeit">
              {(id) => (
                <Input
                  id={id}
                  type="time"
                  value={input.time}
                  onChange={(e) => change({ time: e.target.value })}
                />
              )}
            </Field>
          </div>
          <Field label="Wetter">
            {(id) => (
              <ChoiceSelect
                id={id}
                className="w-full"
                value={input.weather}
                choices={WEATHERS}
                onChange={(weather) => change({ weather })}
                none={{ label: "keines davon", onChoose: () => change({ weather: null }) }}
              />
            )}
          </Field>
          <Field label="Bisherige Tage in der Werkstatt">
            {(id) => (
              <Input
                id={id}
                type="number"
                min={0}
                value={input.days}
                onChange={(e) => change({ days: e.target.value })}
              />
            )}
          </Field>
          <Field
            label="Meistens in"
            hint={`Zählt ab ${TOP_WORKSHOP_MIN_DAYS} bisherigen Tagen in der Werkstatt`}
          >
            {(id) => (
              <ChoiceSelect
                id={id}
                className={cn("w-full", !workshopKnown && "opacity-50")}
                value={input.topWorkshop}
                choices={WORKSHOPS}
                onChange={(topWorkshop) => change({ topWorkshop })}
                none={{
                  label: "keiner bestimmten",
                  onChoose: () => change({ topWorkshop: null }),
                }}
              />
            )}
          </Field>
          <Field label="Anlass">
            {(id) => (
              <ChoiceSelect
                id={id}
                className="w-full"
                value={previewSituation(input)}
                choices={SITUATIONS}
                onChange={(situation) => change(withSituation(input, situation))}
                none={{ label: "keiner", onChoose: () => change({ situation: null }) }}
              />
            )}
          </Field>
        </Section>
        <div className="grid min-w-0 gap-4">
          <KioskPreview greeting={greeting} person={`${SAMPLE_NAME} Muster`} />
          <Card className="gap-0 overflow-hidden py-0" data-testid="greeting-hits">
            {matching.length === 0 && (
              <p className="p-10 text-center text-sm text-muted-foreground">
                Kein Gruss passt
              </p>
            )}
            {matching.map((rule) => (
              <Hit
                key={rule.id}
                rule={rule}
                wins={rule.id === winner?.id}
                outranked={!!winner && rule.rank > winner.rank}
              />
            ))}
          </Card>
        </div>
      </div>
    </GreetingsPage>
  )
}

function Hit({
  rule,
  wins,
  outranked,
}: {
  rule: Omit<StoredRule, "modifiedAt" | "modifiedBy">
  wins: boolean
  outranked: boolean
}) {
  const { illustrations } = useGreetingContent()
  const { play, handlers } = usePlayOnHover()
  return (
    <Link
      to="/greetings/$ruleId"
      params={{ ruleId: rule.id }}
      {...handlers}
      className={cn(
        "grid grid-cols-[1.4rem_3.25rem_minmax(0,1fr)] items-center gap-x-3 border-t px-3.5 py-2 text-sm outline-none first:border-t-0 hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset sm:grid-cols-[1.4rem_3.75rem_minmax(0,1fr)_minmax(0,1fr)]",
        wins && "bg-cog-teal-light hover:bg-cog-teal-light",
        outranked && "opacity-60",
      )}
    >
      <span className="grid size-[22px] place-items-center rounded-full bg-muted text-xs font-semibold">
        {rule.rank}
      </span>
      <GreetingThumb
        illustration={rule.illustration ? illustrations.get(rule.illustration) : undefined}
        n={sampleNumber(rule)}
        play={play}
      />
      <span className="font-semibold wrap-anywhere">{rule.name}</span>
      <span className="text-[13px] text-muted-foreground max-sm:col-start-3">
        {wins ? "erscheint" : describeGreetingWhen(rule.when)}
      </span>
    </Link>
  )
}

function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: (id: string) => ReactNode
}) {
  const id = useId()
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <Label htmlFor={id}>{hint ? <HintText text={hint}>{label}</HintText> : label}</Label>
      {children(id)}
    </div>
  )
}
