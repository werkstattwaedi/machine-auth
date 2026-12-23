// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// One picture (ADM-25): a new upload, or an existing one to rename, recolour,
// replace or delete. Nothing is stored before «Speichern»; whether the SVG is
// acceptable is the server's decision, and its reason is shown here.

import { useMemo, useRef, useState, type ComponentProps } from "react"
import { Link } from "@tanstack/react-router"
import {
  DEFAULT_GREETING_TINT,
  GREETING_LIMITS,
  fillGreetingIllustration,
} from "@oww/shared"
import { Check, Loader2, Trash2, Upload } from "lucide-react"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { Button } from "@modules/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@modules/components/ui/dialog"
import { Input } from "@modules/components/ui/input"
import { Label } from "@modules/components/ui/label"
import { ActionButton } from "@modules/components/hint"
import { svgDataUrl } from "@/lib/still-svg"
import { useGreetingContent, type StoredIllustration, type StoredRule } from "./use-greeting-content"
import { UnsavedChangesGuard } from "./edit-guards"
import { useGreetingCall } from "./use-greeting-call"

/** The server's limit; checked here too, so that a photo isn't sent first. */
const MAX_BYTES = 100 * 1024

export interface PickedFile {
  name: string
  svg: string
  /** Why it can't be used, known without asking the server. */
  problem: string | null
}

async function readSvgFile(file: File): Promise<PickedFile> {
  if (file.size > MAX_BYTES) {
    return { name: file.name, svg: "", problem: "Die Datei ist grösser als 100 KB." }
  }
  const svg = await file.text()
  return { name: file.name, svg, problem: svg.trim() ? null : "Die Datei ist leer." }
}

/** Button that opens the file dialog. */
export function UploadButton({
  onPick,
  children,
  ...props
}: { onPick: (file: PickedFile) => void } & ComponentProps<typeof Button>) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        accept=".svg,image/svg+xml"
        data-testid="svg-file"
        onChange={(e) => {
          const file = e.target.files?.[0]
          // Else choosing the same, meanwhile corrected file fires nothing.
          e.target.value = ""
          if (file) void readSvgFile(file).then(onPick)
        }}
      />
      <Button type="button" {...props} onClick={() => input.current?.click()}>
        <Upload />
        {children}
      </Button>
    </>
  )
}

export function PictureDialog({
  picture,
  initialFile,
  usedBy,
  onClose,
}: {
  /** Absent for a new upload. */
  picture?: StoredIllustration
  initialFile?: PickedFile
  usedBy: StoredRule[]
  onClose: () => void
}) {
  const { illustrations } = useGreetingContent()
  const [file, setFile] = useState(initialFile ?? null)
  // Own edits only: an untouched field follows what another admin stores.
  const [opened] = useState(picture)
  const [own, setOwn] = useState<{ name?: string; tint?: string }>({})
  const name =
    own.name ??
    picture?.name ??
    file?.name.replace(/\.svg$/i, "").slice(0, GREETING_LIMITS.illustrationName) ??
    ""
  const tint = own.tint ?? picture?.tint ?? DEFAULT_GREETING_TINT
  const newName = own.name !== undefined && own.name.trim() !== opened?.name
  const newTint = own.tint !== undefined && own.tint !== opened?.tint
  const [confirming, setConfirming] = useState<"delete" | "discard" | null>(null)
  const save = useGreetingCall<{ id?: string; name: string; svg?: string; tint?: string }>(
    "saveGreetingIllustration",
    {
      errorMessage: "Bild konnte nicht gespeichert werden",
      successMessage: "Bild gespeichert",
    },
  )
  const remove = useGreetingCall<{ id: string }>("deleteGreetingIllustration", {
    errorMessage: "Bild konnte nicht gelöscht werden",
    successMessage: "Bild gelöscht",
  })
  const busy = save.loading || remove.loading

  // The wall colours in use, so a new picture fits the ones around it.
  const tints = useMemo(
    () => [
      ...new Set([
        DEFAULT_GREETING_TINT,
        ...[...illustrations.values()].map((p) => p.tint).sort(),
        ...(picture ? [picture.tint] : []),
      ]),
    ],
    [illustrations, picture],
  )

  const svg = file && !file.problem ? file.svg : picture?.svg
  const src = useMemo(
    () => (svg ? svgDataUrl(fillGreetingIllustration(svg, { name: "", n: 50 })) : null),
    [svg],
  )
  // The browser's verdict, for this drawing only.
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null)
  const broken = src !== null && src === brokenSrc
  const refusal =
    file?.problem ??
    save.error?.message ??
    (broken ? "Das Bild lässt sich nicht anzeigen." : null)
  const changed = !picture || file !== null || newName || newTint
  const unavailable = !name.trim()
    ? "Name fehlt"
    : file && (file.problem || broken)
      ? "Diese Datei geht nicht"
      : changed
        ? null
        : "Nichts geändert"

  const pick = (next: PickedFile) => {
    save.reset()
    setFile(next)
  }
  const doSave = async () => {
    try {
      await save.call({
        // Only what was changed here, so that somebody else's new drawing
        // or name survives; the call always wants a name.
        name: newName || !picture ? name.trim() : picture.name,
        ...(picture ? { id: picture.id } : {}),
        ...(!picture || newTint ? { tint } : {}),
        ...(file ? { svg: file.svg } : {}),
      })
    } catch {
      return
    }
    onClose()
  }
  const doDelete = async () => {
    if (!picture) return
    try {
      await remove.call({ id: picture.id })
    } catch {
      return
    }
    onClose()
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open || busy) return
        if (changed) setConfirming("discard")
        else onClose()
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[calc(100vh-2.5rem)] auto-rows-max overflow-y-auto sm:max-w-[560px]"
      >
        <DialogHeader>
          <DialogTitle className="pr-6 leading-snug wrap-anywhere">
            {picture?.name ?? "Neues Bild"}
          </DialogTitle>
        </DialogHeader>
        <span
          className="block aspect-2/1 overflow-hidden rounded-lg"
          style={{ background: tint }}
        >
          {src && !broken && (
            <img
              alt=""
              className="block size-full"
              src={src}
              onError={() => setBrokenSrc(src)}
            />
          )}
        </span>
        {refusal && (
          <div
            role="alert"
            className="rounded-md bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive wrap-anywhere"
          >
            {refusal}
          </div>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="picture-name">Name</Label>
          <Input
            id="picture-name"
            maxLength={GREETING_LIMITS.illustrationName}
            value={name}
            disabled={busy}
            onChange={(e) => setOwn({ ...own, name: e.target.value })}
          />
        </div>
        <fieldset disabled={busy} className="grid gap-1.5">
          <legend className="mb-1.5 text-sm font-medium">Wandfarbe</legend>
          <div className="flex flex-wrap gap-2">
            {tints.map((option, i) => (
              <label
                key={option}
                className="relative grid size-9 cursor-pointer place-items-center rounded-full border border-black/15 has-checked:ring-2 has-checked:ring-cog-teal-dark has-checked:ring-offset-2 has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50"
                style={{ background: option }}
              >
                <input
                  type="radio"
                  name="picture-tint"
                  className="sr-only"
                  aria-label={`Farbe ${i + 1}`}
                  checked={option === tint}
                  onChange={() => setOwn({ ...own, tint: option })}
                />
                {option === tint && <Check className="size-4" aria-hidden />}
              </label>
            ))}
          </div>
        </fieldset>
        {usedBy.length > 0 && (
          <div className="grid gap-1.5">
            <span className="text-sm font-medium">Verwendet in</span>
            <div className="flex flex-wrap gap-1.5">
              {usedBy.map((rule) => (
                <Link
                  key={rule.id}
                  to="/greetings/$ruleId"
                  params={{ ruleId: rule.id }}
                  className="rounded-full border bg-background px-3 py-0.5 text-[13px] hover:bg-accent"
                >
                  {rule.name}
                </Link>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {picture && (
            <ActionButton
              variant="outline"
              disabled={busy}
              unavailable={usedBy.length > 0 ? "Wird noch verwendet" : null}
              onClick={() => setConfirming("delete")}
            >
              <Trash2 />
              Löschen
            </ActionButton>
          )}
          <UploadButton variant="outline" disabled={busy} onPick={pick}>
            {picture ? "Ersetzen" : "Andere Datei wählen"}
          </UploadButton>
          <ActionButton disabled={busy} unavailable={unavailable} onClick={() => void doSave()}>
            {busy && <Loader2 className="animate-spin" />}
            Speichern
          </ActionButton>
        </div>
        {picture && (
          <ConfirmDialog
            open={confirming === "delete"}
            onOpenChange={(open) => !open && setConfirming(null)}
            title={`«${picture.name}» löschen?`}
            confirmLabel="Löschen"
            destructive
            onConfirm={() => void doDelete()}
          />
        )}
        <ConfirmDialog
          open={confirming === "discard"}
          onOpenChange={(open) => !open && setConfirming(null)}
          title="Änderungen verwerfen?"
          confirmLabel="Verwerfen"
          destructive
          onConfirm={onClose}
        />
        {/* For the links to the rules and the browser's back button. */}
        <UnsavedChangesGuard dirty={changed} saving={busy} />
      </DialogContent>
    </Dialog>
  )
}
