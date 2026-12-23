// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Einstellungen — the newcomers' line and from when on weather counts
// (ADM-22, ADM-27).

import { useMemo, useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import {
  greetingSettingsOrDefault,
  validateGreetingSettings,
  type GreetingSettings,
} from "@oww/shared"
import { Loader2 } from "lucide-react"
import { useDb } from "@modules/lib/firebase-context"
import { useDocument } from "@modules/lib/firestore"
import type { GreetingSettingsDoc, GreetingWeatherDoc } from "@modules/lib/firestore-entities"
import { greetingSettingsRef, greetingWeatherRef } from "@modules/lib/firestore-helpers"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { PageLoading } from "@modules/components/page-loading"
import { QueryError } from "@modules/components/query-error"
import { Input } from "@modules/components/ui/input"
import { Label } from "@modules/components/ui/label"
import { Textarea } from "@modules/components/ui/textarea"
import { cn } from "@modules/lib/utils"
import { ActionButton, HintText } from "@modules/components/hint"
import { ConflictNotice, UnsavedChangesGuard } from "@/components/greeting/edit-guards"
import { useEditorName } from "@/components/greeting/use-editor-name"
import { GreetingsPage } from "@/components/greeting/greetings-page"
import { Section } from "@/components/greeting/section"
import { useGreetingCall } from "@/components/greeting/use-greeting-call"
import {
  describeMeasurement,
  draftToSettings,
  settingsToDraft,
  type WeatherKey,
} from "@/lib/greeting-settings"
import { useStoredDraft } from "@/lib/use-stored-draft"

export const Route = createFileRoute("/_authenticated/greetings/settings")({
  component: SettingsPage,
})

const THRESHOLDS: { key: WeatherKey; label: string; unit: string; hint: string }[] = [
  {
    key: "rainMm",
    label: "Regen ab",
    unit: "mm",
    hint: "Niederschlag der letzten Stunde, mindestens",
  },
  {
    key: "snowMaxC",
    label: "Schnee bis",
    unit: "°C",
    hint: "Gleich viel Niederschlag, aber höchstens so warm",
  },
  { key: "heatC", label: "Hitze ab", unit: "°C", hint: "Höchste Temperatur heute, mindestens" },
  { key: "frostC", label: "Frost bis", unit: "°C", hint: "Temperatur jetzt, höchstens" },
]

function SettingsPage() {
  const db = useDb()
  const settings = useDocument(greetingSettingsRef(db))
  const weather = useDocument(greetingWeatherRef(db))
  if (settings.error) {
    return (
      <GreetingsPage>
        <QueryError context="Grüsse" />
      </GreetingsPage>
    )
  }
  if (settings.loading) {
    return (
      <GreetingsPage>
        <PageLoading />
      </GreetingsPage>
    )
  }
  return <SettingsForm stored={settings.data} weather={weather.data} />
}

function SettingsForm({
  stored,
  weather,
}: {
  /** Null before the first save: the built-in values count. */
  stored: GreetingSettingsDoc | null
  weather: GreetingWeatherDoc | null
}) {
  const save = useGreetingCall<GreetingSettings, { ok: true }>("saveGreetingSettings", {
    errorMessage: "Einstellungen konnten nicht gespeichert werden",
    successMessage: "Einstellungen gespeichert",
  })
  const storedDraft = useMemo(
    () => settingsToDraft(greetingSettingsOrDefault(stored)),
    [stored],
  )
  const form = useStoredDraft(storedDraft, storedDraft, save.loading)
  const { draft, setDraft } = form
  const [confirming, setConfirming] = useState(false)
  const editorName = useEditorName(stored?.modifiedBy)

  const checked = validateGreetingSettings(draftToSettings(draft))
  const problems = checked.ok ? [] : checked.problems
  const problemOf = (path: string) => problems.find((p) => p.path === path)?.message
  const unavailable = problems[0]?.message ?? (form.dirty ? null : "Nichts geändert")

  const doSave = async () => {
    if (!checked.ok) return
    try {
      await save.call(checked.value)
    } catch {
      return
    }
    form.markSaved()
  }

  return (
    <GreetingsPage
      action={
        <ActionButton
          unavailable={unavailable}
          disabled={save.loading}
          onClick={() => (form.conflict ? setConfirming(true) : void doSave())}
        >
          {save.loading && <Loader2 className="animate-spin" />}
          Speichern
        </ActionButton>
      }
    >
      <UnsavedChangesGuard dirty={form.dirty} saving={save.loading} />
      {form.conflict && (
        <ConflictNotice
          message={`${editorName} hat die Einstellungen inzwischen geändert.`}
          onTakeStored={form.takeStored}
        />
      )}
      <div
        // What is typed during a save would be neither saved nor kept.
        inert={save.loading}
        className={cn("grid max-w-[760px] gap-4", save.loading && "opacity-60")}
      >
        <Section title="Anleitung für Neue">
          <Textarea
            rows={3}
            aria-label="Anleitung für Neue"
            aria-invalid={!!problemOf("howto")}
            value={draft.howto}
            onChange={(e) => setDraft({ ...draft, howto: e.target.value })}
          />
          {problemOf("howto") && (
            <p className="text-[13px] text-destructive">{problemOf("howto")}</p>
          )}
        </Section>
        <Section title="Wetter">
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
            {THRESHOLDS.map(({ key, label, unit, hint }) => (
              <div key={key} className="grid min-w-0 content-start gap-1.5">
                <Label htmlFor={`weather-${key}`}>
                  <HintText text={hint}>{label}</HintText>
                </Label>
                <div className="flex items-center gap-2 text-sm">
                  <Input
                    id={`weather-${key}`}
                    // Not type="number": that follows the browser's language and
                    // reads "0,5" as 5. A phone's decimal keypad has no minus.
                    inputMode={key === "rainMm" || key === "heatC" ? "decimal" : "text"}
                    aria-invalid={!!problemOf(`weather.${key}`)}
                    value={draft.weather[key]}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        weather: { ...draft.weather, [key]: e.target.value },
                      })
                    }
                  />
                  {unit}
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
            <span>{describeMeasurement(weather, new Date())}</span>
            <span>Quelle: MeteoSchweiz</span>
          </div>
        </Section>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Änderungen von ${editorName} überschreiben?`}
        confirmLabel="Überschreiben"
        destructive
        onConfirm={() => void doSave()}
      />
    </GreetingsPage>
  )
}
