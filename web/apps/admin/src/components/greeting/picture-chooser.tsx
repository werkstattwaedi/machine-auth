// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react"
import type { GreetingIllustration } from "@oww/shared"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@modules/components/ui/dialog"
import { cn } from "@modules/lib/utils"
import { GreetingThumb } from "./greeting-thumb"
import { usePlayOnHover } from "./use-play-on-hover"
import { useGreetingContent } from "./use-greeting-content"

/** Picture with its name; plays while it is hovered or focused. */
export function PictureCard({
  illustration,
  name,
  detail,
  selected,
  onClick,
}: {
  illustration: GreetingIllustration | undefined
  name: string
  detail?: ReactNode
  selected?: boolean
  onClick: () => void
}) {
  const { play, handlers } = usePlayOnHover()
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      {...handlers}
      className={cn(
        "min-w-0 overflow-hidden rounded-xl border bg-card text-left shadow-sm outline-none hover:border-cog-teal-dark focus-visible:ring-[3px] focus-visible:ring-ring/50",
        selected && "border-cog-teal-dark ring-1 ring-cog-teal-dark",
      )}
    >
      <GreetingThumb illustration={illustration} play={play} className="rounded-none" />
      <span className="block px-3 pt-2 pb-2.5 text-sm">
        <span className="block font-semibold wrap-anywhere">{name}</span>
        {detail && <span className="block text-[13px] text-muted-foreground">{detail}</span>}
      </span>
    </button>
  )
}

export function PictureGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,11.25rem),1fr))] gap-3.5">
      {children}
    </div>
  )
}

export function PictureChooser({
  open,
  onOpenChange,
  value,
  onChoose,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  value: string | null
  onChoose: (illustration: string | null) => void
}) {
  const { illustrations } = useGreetingContent()
  const choose = (id: string | null) => {
    onChoose(id)
    onOpenChange(false)
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[calc(100vh-2.5rem)] auto-rows-max overflow-y-auto sm:max-w-[860px]"
      >
        <DialogHeader>
          <DialogTitle>Bild wählen</DialogTitle>
        </DialogHeader>
        <PictureGrid>
          {[...illustrations.values()].map((picture) => (
            <PictureCard
              key={picture.id}
              illustration={picture}
              name={picture.name}
              selected={picture.id === value}
              onClick={() => choose(picture.id)}
            />
          ))}
          <PictureCard
            illustration={undefined}
            name="Kein Bild"
            selected={value === null}
            onClick={() => choose(null)}
          />
        </PictureGrid>
      </DialogContent>
    </Dialog>
  )
}
