// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** What a CSV file with articles would change, and the button that does it (ADR-0057). */

import { CircleCheck, Loader2, TriangleAlert } from "lucide-react"
import {
  ChangeEffects,
  ChangeRecords,
  McpText,
  namesOfRecords,
} from "@modules/components/change-records"
import { Button } from "@modules/components/ui/button"
import { Card } from "@modules/components/ui/card"
import type { useCatalogUpload } from "@/lib/use-catalog-upload"

export function CatalogUploadPreview({ of }: { of: ReturnType<typeof useCatalogUpload> }) {
  const { file, checked, checking, applying } = of
  if (!file) return null
  if (!checked) {
    return checking ? (
      <Loader2 className="size-5 animate-spin" aria-label="Wird geprüft" />
    ) : (
      <Button variant="outline" onClick={() => void of.choose(file)}>
        Nochmals prüfen
      </Button>
    )
  }

  const { upload, outdated } = checked
  const { problems, refusals, items } = upload
  return (
    <div className="space-y-4">
      {upload.applied && (
        <p role="status" className="flex items-center gap-2 rounded-md bg-cog-teal-light p-3 text-sm">
          <CircleCheck className="size-4 shrink-0" aria-hidden />
          Übernommen
        </p>
      )}
      {outdated && (
        <p role="alert" className="flex gap-2 rounded-md bg-oww-gold-light p-3 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          Noch nicht übernommen: Das Inventar hat sich inzwischen geändert. Hier ist der neue Stand.
        </p>
      )}
      {problems.length > 0 && (
        <Card className="gap-2 border-destructive p-4">
          <h2 className="font-medium">In der Datei korrigieren und nochmals hochladen</h2>
          <ul className="space-y-1 text-sm">
            {problems.map(({ line, message }, i) => (
              <li key={i}>
                <span className="mr-2 text-muted-foreground tabular-nums">Zeile {line}</span>
                {message}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {items.map((item) => (
        <Card key={item.index} className="gap-4 p-4">
          <h2 className="font-heading text-base">
            {item.label}
            {item.records.length > 0 && (
              <span className="text-muted-foreground"> {namesOfRecords(item.records)}</span>
            )}
          </h2>
          <ChangeEffects effects={item.effects} problem={item.problem} />
          <ChangeRecords records={item.records} />
        </Card>
      ))}
      {refusals.map((refusal, i) => (
        <p key={i} role="alert" className="text-sm text-destructive">
          <McpText parts={refusal} />
        </p>
      ))}
      {!upload.applied && problems.length === 0 && (
        <div className="sticky bottom-0 flex justify-end md:-bottom-8 border-t bg-background py-4">
          <Button disabled={!upload.applicable || applying} onClick={() => void of.confirm()}>
            {applying && <Loader2 className="animate-spin" />}
            Übernehmen
          </Button>
        </div>
      )}
    </div>
  )
}
