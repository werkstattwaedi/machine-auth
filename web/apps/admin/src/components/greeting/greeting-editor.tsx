// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The form for one greeting rule with its live preview (ADM-22, ADM-23).

import { useMemo, useRef, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import {
  DEFAULT_GREETING_TINT,
  GREETING_LIMITS,
  GREETING_RANKS,
  type GreetingRule,
  type GreetingText,
} from "@oww/shared"
import { Copy, Ellipsis, Loader2, Play, Plus, Trash2 } from "lucide-react"
import { KioskPreview } from "@modules/components/greeting/kiosk-preview"
import { toKioskGreeting } from "@modules/lib/kiosk-greeting"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { Button } from "@modules/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@modules/components/ui/dropdown-menu"
import { Input } from "@modules/components/ui/input"
import { Label } from "@modules/components/ui/label"
import { cn } from "@modules/lib/utils"
import { FilterPills } from "@/components/admin/filter-pills"
import { ActionButton, ActionSwitch, HintText } from "@modules/components/hint"
import { PageHeader } from "@modules/components/page-header"
import {
  LONG_SAMPLE_NAME,
  SAMPLE_NAME,
  draftProblems,
  draftToRule,
  emptyText,
  isLayout,
  ruleToDraft,
  sampleNumber,
  storePlaceholders,
  tilesOf,
  withLayout,
  type RuleDraft,
} from "@/lib/greeting-draft"
import { useMounted } from "@/lib/use-mounted"
import { useStoredDraft } from "@/lib/use-stored-draft"
import { ChoiceSelect } from "./choice-select"
import { ConditionBuilder } from "./condition-builder"
import { ConflictNotice, UnsavedChangesGuard } from "./edit-guards"
import { useEditorName } from "./use-editor-name"
import { useGreetingContent, type StoredRule } from "./use-greeting-content"
import { GreetingThumb } from "./greeting-thumb"
import { usePlayOnHover } from "./use-play-on-hover"
import { LayoutPicker } from "./layout-picker"
import { PictureChooser } from "./picture-chooser"
import { Section } from "./section"
import { TextEditor } from "./text-editor"
import { useGreetingCall } from "./use-greeting-call"

const RANKS = Object.entries(GREETING_RANKS).map(([rank, label]) => ({
  value: Number(rank),
  label: `${rank} · ${label}`,
}))

export function GreetingEditor({
  id,
  initial,
  stored,
  isCopy = false,
  onReload,
}: {
  /** Absent for a new rule. */
  id?: string
  initial: RuleDraft
  /** The doc as it is now; undefined for a new rule or once it was deleted. */
  stored?: StoredRule
  /** A copy is worth saving as it stands. */
  isCopy?: boolean
  /** Start over from the stored doc, also when this form can't show it. */
  onReload?: () => void
}) {
  const navigate = useNavigate()
  const { illustrations } = useGreetingContent()
  const save = useGreetingCall<{ id?: string; rule: GreetingRule }>("saveGreetingRule", {
    errorMessage: "Gruss konnte nicht gespeichert werden",
    successMessage: "Gruss gespeichert",
  })
  const remove = useGreetingCall<{ id: string }>("deleteGreetingRule", {
    errorMessage: "Gruss konnte nicht gelöscht werden",
    successMessage: "Gruss gelöscht",
  })
  const busy = save.loading || remove.loading

  const storedDraft = useMemo(
    () => (stored ? (ruleToDraft(stored) ?? undefined) : undefined),
    [stored],
  )
  const form = useStoredDraft(storedDraft, initial, busy)
  const { draft, setDraft } = form
  // Another admin's newer build may store what this one has no fields for.
  const unreadable = stored !== undefined && !storedDraft && !busy
  const conflict = form.conflict || unreadable
  const change = (part: Partial<RuleDraft>) => setDraft({ ...draft, ...part })
  const dirty = form.dirty || isCopy

  // The own snapshot arrives before the answer to the call: from the click on,
  // a rule that disappears was deleted here.
  const leaving = useRef(false)
  const mounted = useMounted()
  const [deleting, setDeleting] = useState(false)
  const gone = id !== undefined && !stored && !deleting
  const editorName = useEditorName(stored?.modifiedBy)

  const problems = draftProblems(draft, illustrations)
  const unavailable = gone
    ? "Dieser Gruss wurde gelöscht"
    : (problems[0]?.message ?? (dirty ? null : "Nichts geändert"))

  const [current, setCurrent] = useState(0)
  const shownText = Math.min(current, draft.texts.length - 1)
  const [longName, setLongName] = useState(false)
  const [replays, setReplays] = useState(0)
  const [choosing, setChoosing] = useState(false)
  const [confirming, setConfirming] = useState<"overwrite" | "delete" | null>(null)
  const pictureHover = usePlayOnHover()

  const leave = () => {
    if (!mounted.current) return
    leaving.current = true
    void navigate({ to: "/greetings" })
  }
  const doSave = async () => {
    try {
      await save.call({ ...(id ? { id } : {}), rule: draftToRule(draft) })
    } catch {
      return
    }
    leave()
  }
  const doDelete = async () => {
    if (!id) return
    setDeleting(true)
    try {
      await remove.call({ id })
    } catch {
      setDeleting(false)
      return
    }
    leave()
  }

  const setText = (index: number, text: GreetingText) =>
    change({ texts: draft.texts.map((t, i) => (i === index ? text : t)) })

  const picture = draft.illustration ? illustrations.get(draft.illustration) : undefined
  const n = sampleNumber(draft)
  const name = longName ? LONG_SAMPLE_NAME : SAMPLE_NAME
  const title = id ? (stored?.name ?? initial.name) : "Neuer Gruss"

  return (
    <div>
      <UnsavedChangesGuard dirty={dirty} saving={busy} leaving={leaving} />
      <PageHeader
        title={title}
        backTo="/greetings"
        backLabel="Zurück zu den Grüssen"
        action={
          <div className="flex items-center gap-2.5 text-sm">
            <ActionSwitch
              id="greeting-active"
              checked={draft.active}
              disabled={busy}
              onCheckedChange={(active) => change({ active })}
            />
            <Label htmlFor="greeting-active" className="font-normal">
              {draft.active ? "Eingeschaltet" : "Ausgeschaltet"}
            </Label>
            {id && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    aria-label="Weitere Aktionen"
                    disabled={busy}
                  >
                    <Ellipsis />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuItem
                    disabled={gone}
                    onSelect={() =>
                      void navigate({ to: "/greetings/new", search: { copy: id } })
                    }
                  >
                    <Copy />
                    Duplizieren
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={gone} onSelect={() => setConfirming("delete")}>
                    <Trash2 />
                    Löschen
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <ActionButton
              unavailable={unavailable}
              disabled={busy}
              onClick={() => (conflict ? setConfirming("overwrite") : void doSave())}
            >
              {busy && <Loader2 className="animate-spin" />}
              Speichern
            </ActionButton>
          </div>
        }
      />

      {(gone || conflict) && (
        <div className="mb-4">
          <ConflictNotice
            message={
              gone
                ? "Dieser Gruss wurde inzwischen gelöscht."
                : `${editorName} hat diesen Gruss inzwischen geändert.`
            }
            onTakeStored={unreadable ? onReload : conflict ? form.takeStored : undefined}
          />
        </div>
      )}

      <div className="grid items-start gap-6 min-[69rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        {/* On a narrow screen the preview comes first, as at the kiosk. */}
        <div className="grid min-w-0 gap-3 min-[69rem]:sticky min-[69rem]:top-0 min-[69rem]:order-2">
          {isLayout(draft.layout) ? (
            <KioskPreview
              key={replays}
              person={longName ? `${name} Ann` : `${name} Muster`}
              greeting={toKioskGreeting({
                layout: draft.layout,
                text: storedText(draft.texts[shownText] ?? emptyText()),
                illustration: picture,
                name,
                n,
                howto: null,
                countdownSeconds: draft.when.situation === "firstBadge" ? null : 5,
              })}
            />
          ) : (
            <div className="grid aspect-video place-items-center rounded-lg border bg-muted text-sm text-muted-foreground">
              Keine Vorschau
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <FilterPills
              options={[
                { value: "short", label: SAMPLE_NAME },
                { value: "long", label: "Langer Name" },
              ]}
              value={longName ? "long" : "short"}
              onChange={(v) => setLongName(v === "long")}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReplays((r) => r + 1)}
            >
              <Play />
              Nochmals abspielen
            </Button>
          </div>
        </div>

        {/* Remounted when the draft was replaced from outside: fields with a
            text state of their own would keep the old one. */}
        <div
          key={form.epoch}
          // What is typed during a save would be neither saved nor kept.
          inert={busy}
          className={cn("grid min-w-0 gap-4", busy && "opacity-60")}
        >
          <Section>
            <div className="grid gap-3.5 sm:grid-cols-2">
              <div className="grid min-w-0 content-start gap-1.5">
                <Label htmlFor="greeting-name">Name</Label>
                <Input
                  id="greeting-name"
                  maxLength={GREETING_LIMITS.name}
                  value={draft.name}
                  onChange={(e) => change({ name: e.target.value })}
                />
              </div>
              <div className="grid min-w-0 content-start gap-1.5">
                <Label htmlFor="greeting-rank">
                  <HintText text="Passen mehrere Grüsse, erscheint der mit der kleinsten Zahl.">
                    Vorrang
                  </HintText>
                </Label>
                <ChoiceSelect
                  id="greeting-rank"
                  className="w-full"
                  value={draft.rank}
                  choices={RANKS}
                  onChange={(rank) => change({ rank })}
                />
              </div>
            </div>
            <h2 className="mt-1 text-lg font-semibold">Wann</h2>
            <ConditionBuilder when={draft.when} onChange={(when) => change({ when })} />
          </Section>

          <Section
            title="Texte"
            action={
              <ActionButton
                variant="outline"
                size="sm"
                unavailable={
                  draft.texts.length >= GREETING_LIMITS.texts
                    ? `Höchstens ${GREETING_LIMITS.texts} Texte pro Gruss`
                    : null
                }
                onClick={() => {
                  const text = emptyText()
                  if (draft.layout === "steps") text.tiles = tilesOf(text)
                  change({ texts: [...draft.texts, text] })
                  setCurrent(draft.texts.length)
                }}
              >
                <Plus />
                Text
              </ActionButton>
            }
          >
            {draft.texts.map((text, i) => (
              <TextEditor
                key={i}
                index={i}
                text={text}
                layout={draft.layout}
                problems={problems}
                selected={i === shownText}
                onSelect={() => setCurrent(i)}
                onChange={(next) => setText(i, next)}
                onRemove={
                  draft.texts.length > 1
                    ? () => {
                        change({ texts: draft.texts.filter((_, j) => j !== i) })
                        setCurrent(i < shownText ? shownText - 1 : shownText)
                      }
                    : undefined
                }
              />
            ))}
          </Section>

          <Section title="Darstellung">
            {!isLayout(draft.layout) && (
              <p className="text-sm text-destructive">
                {`Das Layout «${draft.layout}» gibt es nicht`}
              </p>
            )}
            <LayoutPicker
              value={draft.layout}
              tint={picture?.tint ?? DEFAULT_GREETING_TINT}
              onChange={(layout) => setDraft(withLayout(draft, layout))}
            />
            <button
              type="button"
              onClick={() => setChoosing(true)}
              {...pictureHover.handlers}
              className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-3 rounded-lg border bg-background p-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              <GreetingThumb illustration={picture} n={n} play={pictureHover.play} />
              <span>
                <span className="block font-semibold wrap-anywhere">
                  {picture?.name ?? (draft.illustration ? "Bild fehlt" : "Kein Bild")}
                </span>
                <span className="block text-[13px] text-muted-foreground">Bild wählen</span>
              </span>
            </button>
          </Section>
        </div>
      </div>

      <PictureChooser
        open={choosing}
        onOpenChange={setChoosing}
        value={draft.illustration}
        onChoose={(illustration) => change({ illustration })}
      />
      <ConfirmDialog
        open={confirming === "delete"}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={`«${title}» löschen?`}
        confirmLabel="Löschen"
        destructive
        onConfirm={() => void doDelete()}
      />
      <ConfirmDialog
        open={confirming === "overwrite"}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={`Änderungen von ${editorName} überschreiben?`}
        confirmLabel="Überschreiben"
        destructive
        onConfirm={() => void doSave()}
      />
    </div>
  )
}

function storedText(text: GreetingText): GreetingText {
  return {
    title: storePlaceholders(text.title),
    line: storePlaceholders(text.line),
    tiles: tilesOf(text).map((tile) => ({
      heading: storePlaceholders(tile.heading),
      text: storePlaceholders(tile.text),
    })),
  }
}
