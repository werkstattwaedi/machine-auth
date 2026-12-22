// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The people on the open checkout, on screen and stored (#872). The same
 * visit may be open on a phone and at the kiosk, so what is stored is what
 * counts: the screen follows it, except for what is being edited here, and
 * writes only that.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import type { CheckoutPerson, PersonsAction } from "./use-checkout-state"
import { validatePerson } from "./validation"

/** Typing pauses this long before the letters so far are saved. */
export const TYPING_SAVE_DELAY_MS = 800

const nameOf = (p: CheckoutPerson) => `${p.firstName} ${p.lastName}`.trim()

/** What of a person is stored; the split of the name isn't. */
export function personSignature(p: CheckoutPerson): string {
  return JSON.stringify([
    nameOf(p),
    p.email ?? "",
    p.userType,
    p.usageType,
    p.userId ?? "",
    p.savedPersonId ?? "",
    p.billingCompany ?? "",
    p.billingStreet ?? "",
    p.billingZip ?? "",
    p.billingCity ?? "",
  ])
}

export function rosterSignature(persons: readonly CheckoutPerson[]): string {
  return persons.map(personSignature).join("\n")
}

/** Stored lines have no id: the same person, most certain first. */
const SAME_PERSON: ((a: CheckoutPerson, b: CheckoutPerson) => boolean)[] = [
  (a, b) => personSignature(a) === personSignature(b),
  (a, b) => !!a.userId && a.userId === b.userId,
  (a, b) => !!a.savedPersonId && a.savedPersonId === b.savedPersonId,
  (a, b) => !a.userId && !b.userId && nameOf(a) === nameOf(b),
]

/**
 * The stored roster changed elsewhere. `synced` is the one the screen was
 * last in step with (its ids are the screen's). A line being edited here
 * keeps its edits, one not stored yet stays at the end; one removed here
 * stays removed, and one removed elsewhere goes, edited or not.
 */
export function mergeRoster(
  local: readonly CheckoutPerson[],
  synced: readonly CheckoutPerson[],
  stored: readonly CheckoutPerson[],
  edited: ReadonlySet<string>,
): { persons: CheckoutPerson[]; synced: CheckoutPerson[] } {
  const matches = new Map<CheckoutPerson, CheckoutPerson>()
  const free = new Set(synced)
  for (const same of SAME_PERSON) {
    for (const line of stored) {
      if (matches.has(line)) continue
      const match = [...free].find((s) => same(s, line))
      if (!match) continue
      matches.set(line, match)
      free.delete(match)
    }
  }
  const persons: CheckoutPerson[] = []
  const nowSynced = stored.map((line) => {
    const id = matches.get(line)?.id
    if (!id) {
      persons.push(line)
      return line
    }
    const mine = local.find((p) => p.id === id)
    if (mine) {
      const keep =
        edited.has(id) || personSignature(mine) === personSignature(line)
      persons.push(keep ? mine : { ...line, id })
    }
    return { ...line, id }
  })
  const syncedIds = new Set(synced.map((p) => p.id))
  persons.push(...local.filter((p) => !syncedIds.has(p.id)))
  return { persons, synced: nowSynced }
}

/** The complete lines; a stored one that isn't at the moment stays as it is
 * stored. */
export function rosterToSave(
  local: readonly CheckoutPerson[],
  synced: readonly CheckoutPerson[],
  isAnonymous: boolean,
): CheckoutPerson[] {
  return local.flatMap((p, i) => {
    if (Object.keys(validatePerson(p, isAnonymous, i === 0)).length === 0) return [p]
    const stored = synced.find((s) => s.id === p.id)
    return stored ? [stored] : []
  })
}

interface RosterSyncOptions {
  persons: CheckoutPerson[]
  dispatch: React.Dispatch<PersonsAction>
  isAnonymous: boolean
  /** The open checkout's people; null without one. */
  stored: {
    checkoutId: string
    persons: CheckoutPerson[]
    /** A visit is running (not only a purchase): edits are saved at once. */
    running: boolean
  } | null
  /** Rejects when it failed, already told. Writes land in the order they are
   * made in: the Firestore client queues them. */
  save: (checkoutId: string, persons: CheckoutPerson[]) => Promise<void>
}

export function useRosterSync(options: RosterSyncOptions) {
  const { persons, dispatch, stored } = options
  const latest = useRef(options)
  latest.current = options

  const synced = useRef<{
    checkoutId: string
    persons: CheckoutPerson[]
    // It may turn into a mere purchase while its people are being changed;
    // the change back must be saved as well.
    running: boolean
  } | null>(null)
  const edited = useRef(new Set<string>())
  /** Edited on the page that saves at once, and not saved yet. */
  const dirty = useRef(false)
  const typing = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const [writing, setWriting] = useState(0)

  /** The screen's roster is on its way to the checkout. */
  const written = useCallback((checkoutId: string, roster: CheckoutPerson[]) => {
    if (synced.current?.checkoutId !== checkoutId) return
    synced.current.persons = roster
    for (const p of latest.current.persons) {
      if (roster.some((r) => personSignature(r) === personSignature(p))) {
        edited.current.delete(p.id)
      }
    }
    dirty.current = false
    typing.current = false
    clearTimeout(timer.current)
  }, [])

  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const { persons, isAnonymous, save } = latest.current
    const now = synced.current
    if (!dirty.current || !now?.running) return
    const roster = rosterToSave(persons, now.persons, isAnonymous)
    const changed = rosterSignature(roster) !== rosterSignature(now.persons)
    written(now.checkoutId, roster)
    if (!changed || roster.length === 0) return
    setWriting((n) => n + 1)
    save(now.checkoutId, roster)
      // A refused write is undone by the query, which the screen follows.
      .catch(() => {})
      .finally(() => setWriting((n) => n - 1))
  }, [written])

  useEffect(() => {
    if (!stored) {
      synced.current = null
      edited.current.clear()
      dirty.current = false
      clearTimeout(timer.current)
      return
    }
    const now = synced.current
    if (now?.checkoutId !== stored.checkoutId) {
      synced.current = { ...stored }
      edited.current.clear()
      dirty.current = false
      if (stored.persons.length > 0) {
        dispatch({ type: "REPLACE_PERSONS", persons: stored.persons })
      }
      return
    }
    now.running ||= stored.running
    if (rosterSignature(now.persons) === rosterSignature(stored.persons)) return
    const merged = mergeRoster(
      latest.current.persons,
      now.persons,
      stored.persons,
      edited.current,
    )
    now.persons = merged.synced
    if (merged.persons.length > 0) {
      dispatch({ type: "REPLACE_PERSONS", persons: merged.persons })
    }
  }, [stored, dispatch])

  useEffect(() => {
    if (!dirty.current) return
    clearTimeout(timer.current)
    if (typing.current) timer.current = setTimeout(flush, TYPING_SAVE_DELAY_MS)
    else flush()
  }, [persons, flush])
  useEffect(() => () => flush(), [flush])

  /** An edit that goes along with the next step's write. */
  const edit = useCallback(
    (action: PersonsAction) => {
      if (action.type === "UPDATE_PERSON") edited.current.add(action.id)
      dispatch(action)
    },
    [dispatch],
  )
  /** An edit that is saved right away when a visit is running. */
  const editAndSave = useCallback(
    (action: PersonsAction) => {
      dirty.current = true
      typing.current =
        action.type === "UPDATE_PERSON" &&
        !("usageType" in action.updates || "savedPersonId" in action.updates)
      edit(action)
    },
    [edit],
  )

  /** Something on screen isn't stored (yet). */
  const unsaved = () => {
    const now = synced.current
    return (
      writing > 0 ||
      (!!now &&
        rosterSignature(persons) !== rosterSignature(now.persons) &&
        (dirty.current ||
          edited.current.size > 0 ||
          persons.some((p) => !now.persons.some((s) => s.id === p.id))))
    )
  }

  return { edit, editAndSave, written, unsaved }
}
