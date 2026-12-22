// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { createFileRoute } from "@tanstack/react-router"
import { Card } from "@modules/components/ui/card"
import { useGreetingContent } from "@/components/greeting/use-greeting-content"
import { GreetingsPage } from "@/components/greeting/greetings-page"
import { PictureCard, PictureGrid } from "@/components/greeting/picture-chooser"
import {
  PictureDialog,
  UploadButton,
  type PickedFile,
} from "@/components/greeting/picture-dialog"

export const Route = createFileRoute("/_authenticated/greetings/pictures")({
  component: PicturesPage,
})

function PicturesPage() {
  const { rules, illustrations } = useGreetingContent()
  const [open, setOpen] = useState<{ id: string } | { file: PickedFile } | null>(null)
  const usedBy = (id: string) => 
    rules
      .filter((rule) => rule.illustration === id)
      .sort((a, b) => a.name.localeCompare(b.name, "de-CH", { numeric: true }))
  const picture = open && "id" in open ? illustrations.get(open.id) : undefined

  return (
    <GreetingsPage
      action={
        <UploadButton onPick={(file) => setOpen({ file })}>SVG hochladen</UploadButton>
      }
    >
      {illustrations.size === 0 ? (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          Noch keine Bilder
        </Card>
      ) : (
        <PictureGrid>
          {[...illustrations.values()].map((p) => (
            <PictureCard
              key={p.id}
              illustration={p}
              name={p.name}
              detail={usage(usedBy(p.id).length)}
              onClick={() => setOpen({ id: p.id })}
            />
          ))}
        </PictureGrid>
      )}
      {picture && (
        <PictureDialog
          key={picture.id}
          picture={picture}
          usedBy={usedBy(picture.id)}
          onClose={() => setOpen(null)}
        />
      )}
      {open && "file" in open && (
        <PictureDialog initialFile={open.file} usedBy={[]} onClose={() => setOpen(null)} />
      )}
    </GreetingsPage>
  )
}

function usage(count: number): string {
  if (count === 0) return "nicht verwendet"
  return count === 1 ? "1 Gruss" : `${count} Grüsse`
}
