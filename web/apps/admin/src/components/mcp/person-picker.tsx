// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useId, useMemo, useState } from "react"
import { Search } from "lucide-react"
import { useDb } from "@modules/lib/firebase-context"
import { useCollection } from "@modules/lib/firestore"
import { usersCollection } from "@modules/lib/firestore-helpers"
import { normalizeSearchText } from "@modules/lib/text-search"
import { formatFullName } from "@modules/lib/username-utils"
import { Button } from "@modules/components/ui/button"
import { Input } from "@modules/components/ui/input"
import { Label } from "@modules/components/ui/label"

export interface PickedPerson {
  id: string
  name: string
  email: string | null
}

/** More hits than this and typing on is faster than reading. */
const MAX_HITS = 8

/** Search for one person. The e-mail tells people with the same name apart. */
export function PersonPicker({
  label,
  picked,
  onPick,
  disabled,
}: {
  label: string
  picked: PickedPerson | null
  onPick: (person: PickedPerson | null) => void
  disabled?: boolean
}) {
  const db = useDb()
  const id = useId()
  // The query LookupProvider streams anyway, so this shares its watch.
  const { data: users, loading } = useCollection(usersCollection(db))
  const [search, setSearch] = useState("")

  const hits = useMemo(() => {
    const words = normalizeSearchText(search).split(" ").filter(Boolean)
    if (words.length === 0) return []
    return users
      .map((user) => ({ id: user.id, name: formatFullName(user, "–"), email: user.email ?? null }))
      .filter((person) => {
        const text = normalizeSearchText(`${person.name} ${person.email ?? ""}`)
        return words.every((word) => text.includes(word))
      })
      .sort((a, b) => a.name.localeCompare(b.name, "de-CH"))
  }, [users, search])

  if (picked) {
    return (
      <div className="space-y-2">
        <Label>{label}</Label>
        <div className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
          <PersonLine person={picked} />
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onPick(null)}>
            Ändern
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
        <Input
          id={id}
          placeholder="Name oder E-Mail …"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-8"
          autoComplete="off"
          autoFocus
        />
      </div>
      {hits.length > 0 && (
        <ul className="divide-y divide-border rounded-md border border-border" aria-label="Treffer">
          {hits.slice(0, MAX_HITS).map((person) => (
            <li key={person.id}>
              <button
                type="button"
                className="w-full px-3 py-2 text-left outline-none hover:bg-muted focus-visible:bg-muted"
                onClick={() => onPick(person)}
              >
                <PersonLine person={person} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {hits.length > MAX_HITS && (
        <p className="text-sm text-muted-foreground">+ {hits.length - MAX_HITS} weitere</p>
      )}
      {!loading && search.trim() !== "" && hits.length === 0 && (
        <p className="text-sm text-muted-foreground">Keine Person gefunden</p>
      )}
    </div>
  )
}

function PersonLine({ person }: { person: PickedPerson }) {
  return (
    <span className="flex min-w-0 flex-wrap gap-x-3 text-sm">
      <span className="font-medium">{person.name}</span>
      <span className="text-muted-foreground wrap-anywhere">{person.email ?? "–"}</span>
    </span>
  )
}
