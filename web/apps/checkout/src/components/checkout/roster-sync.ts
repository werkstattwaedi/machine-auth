// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The people on the open checkout, on screen and stored (#872). The same
 * visit may be open on a phone and at the kiosk, so what is stored is what
 * counts: the screen follows it, except for what is being edited here. A save
 * brings the edits to the roster as it is stored by then, never the whole
 * list as this screen knows it.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import {
  personsReducer,
  type CheckoutPerson,
  type PersonsAction,
} from "./use-checkout-state"
import { validatePerson } from "./validation"
import { VisitClosedError } from "./visit-closed"

/** Typing pauses this long before the letters so far are saved. */
export const TYPING_SAVE_DELAY_MS = 800
/** `saveNow` gives up then: a kiosk waits for it before it is reset. */
export const SAVE_NOW_TIMEOUT_MS = 8_000

/** The name as it is stored: in one piece, so spare spaces would move the
 * split and make it another name when read back. */
export const personName = (p: Pick<CheckoutPerson, "firstName" | "lastName">) =>
  `${p.firstName ?? ""} ${p.lastName ?? ""}`.replace(/\s+/g, " ").trim()

/** What of a person is stored, in the pieces two devices may change
 * independently: an address or a name is one, not a mix of two. */
const FIELDS = {
  name: ["firstName", "lastName"],
  email: ["email"],
  userType: ["userType"],
  usageType: ["usageType"],
  userId: ["userId"],
  savedPersonId: ["savedPersonId"],
  billing: ["billingCompany", "billingStreet", "billingZip", "billingCity"],
} satisfies Record<string, (keyof CheckoutPerson)[]>
type Field = keyof typeof FIELDS
const FIELD_NAMES = Object.keys(FIELDS) as Field[]

const valueOf = (p: CheckoutPerson, field: Field): string =>
  field === "name"
    ? personName(p)
    : JSON.stringify(FIELDS[field].map((key) => p[key] ?? ""))

export function personSignature(p: CheckoutPerson): string {
  return JSON.stringify(FIELD_NAMES.map((field) => valueOf(p, field)))
}

export function rosterSignature(persons: readonly CheckoutPerson[]): string {
  return persons.map(personSignature).join("\n")
}

/** Per line id, what was edited here and isn't stored yet. */
export type RosterEdits = ReadonlyMap<string, ReadonlySet<Field>>

/** Who a line is, on every device: given when the line is made, stored with
 * it. A line read from a checkout without one has it from its next save on. */
export const lineIdOf = (p: Pick<CheckoutPerson, "id" | "lineId">): string =>
  p.lineId ?? p.id

/** The same person, most certain first. An account, like a saved person, is on
 * a visit once, whichever device put it there. A name says nothing. */
const SAME_PERSON: ((a: CheckoutPerson, b: CheckoutPerson) => boolean)[] = [
  (a, b) => lineIdOf(a) === lineIdOf(b),
  (a, b) => !!a.userId && a.userId === b.userId,
  (a, b) => !!a.savedPersonId && a.savedPersonId === b.savedPersonId,
]

/** Each person once, on their first line. */
export function uniquePersons(persons: readonly CheckoutPerson[]): CheckoutPerson[] {
  return persons.filter(
    (p, i) => !persons.slice(0, i).some((q) => SAME_PERSON.some((same) => same(p, q))),
  )
}

/**
 * Which line of the screen each stored one is: one it was in `synced` with,
 * or one added here that has got there another way (`added`).
 */
function matchLines(
  stored: readonly CheckoutPerson[],
  synced: readonly CheckoutPerson[],
  added: readonly CheckoutPerson[],
): Map<CheckoutPerson, CheckoutPerson> {
  const matches = new Map<CheckoutPerson, CheckoutPerson>()
  const free = new Set([...synced, ...added])
  const pair = (line: CheckoutPerson, known: CheckoutPerson | undefined) => {
    if (!known) return
    matches.set(line, known)
    free.delete(known)
  }
  for (const same of SAME_PERSON) {
    for (const line of stored) {
      if (!matches.has(line)) pair(line, [...free].find((k) => same(k, line)))
    }
  }
  // A line stored without an id (by an older app, or the server) can only be
  // told by all it says, and only when as many say the same as before.
  for (const line of stored) {
    if (matches.has(line)) continue
    const alike = (p: CheckoutPerson) => personSignature(p) === personSignature(line)
    const lines = stored.filter((l) => !matches.has(l) && alike(l))
    const known = synced.filter((k) => free.has(k) && alike(k))
    if (lines.length !== known.length) continue
    lines.forEach((l, i) => {
      if (!l.lineId || !known[i].lineId) pair(l, known[i])
    })
  }
  return matches
}

/** The line on screen with what changed elsewhere; an edit made here wins.
 * `before` is null for one that wasn't known to be stored. */
function mergeLine(
  mine: CheckoutPerson,
  before: CheckoutPerson | null,
  stored: CheckoutPerson,
  edited: ReadonlySet<Field> | undefined,
): CheckoutPerson {
  let line = mine
  for (const field of FIELD_NAMES) {
    const now = valueOf(stored, field)
    if (
      edited?.has(field) ||
      (before && now === valueOf(before, field)) ||
      now === valueOf(mine, field)
    ) {
      continue
    }
    line = { ...line }
    for (const key of FIELDS[field]) Object.assign(line, { [key]: stored[key] })
  }
  return stored.lineId && stored.lineId !== lineIdOf(mine)
    ? { ...line, lineId: stored.lineId }
    : line
}

/**
 * The stored roster changed elsewhere. `synced` is the one the screen was
 * last in step with (its ids are the screen's). A person not stored yet stays
 * at the end; one removed here stays removed, and one removed elsewhere goes,
 * edited or not.
 */
export function mergeRoster(
  local: readonly CheckoutPerson[],
  synced: readonly CheckoutPerson[],
  stored: readonly CheckoutPerson[],
  edits: RosterEdits,
): { persons: CheckoutPerson[]; synced: CheckoutPerson[] } {
  const syncedIds = new Set(synced.map((p) => p.id))
  const added = local.filter((p) => !syncedIds.has(p.id))
  const matches = matchLines(stored, synced, added)
  const persons: CheckoutPerson[] = []
  const nowSynced = stored.map((line) => {
    const known = matches.get(line)
    if (!known) {
      persons.push(line)
      return line
    }
    const { id } = known
    const before = syncedIds.has(id) ? known : null
    const mine = local.find((p) => p.id === id)
    if (mine) persons.push(mergeLine(mine, before, line, edits.get(id)))
    return { ...line, id, lineId: line.lineId ?? known.lineId }
  })
  const arrived = new Set(matches.values())
  persons.push(...added.filter((p) => !arrived.has(p)))
  return { persons: uniquePersons(persons), synced: nowSynced }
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
    /** Grows with every write: tells an older snapshot from a newer one. */
    version: number
    persons: CheckoutPerson[]
    /** A visit is running (not only a purchase): edits are saved at once. */
    running: boolean
  } | null
  /**
   * One transaction: `merge` gets the roster as it is stored right now and
   * returns the one to store, or null when there is nothing to. It may run
   * more than once. Rejects when the save failed, already told.
   */
  save: (
    checkoutId: string,
    merge: (
      persons: CheckoutPerson[],
      version: number,
    ) => CheckoutPerson[] | null,
  ) => Promise<unknown>
}

/** What a save found and left. */
interface Merged {
  fresh: CheckoutPerson[]
  before: CheckoutPerson[]
  roster: CheckoutPerson[]
  since: number
}

export function useRosterSync(options: RosterSyncOptions) {
  const { persons, dispatch, stored } = options
  const checkoutId = stored?.checkoutId
  const latest = useRef(options)
  latest.current = options

  const synced = useRef<{
    checkoutId: string
    persons: CheckoutPerson[]
    // It may turn into a mere purchase while its people are being changed;
    // the change back must be saved as well.
    running: boolean
    /** A snapshot older than this one says nothing new. */
    since: number
  } | null>(null)
  const edits = useRef(new Map<string, Set<Field>>())
  /** Edited on the page that saves at once, and not saved yet. */
  const dirty = useRef(false)
  const typing = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const saving = useRef(false)
  // State as well: a snapshot held back during a save is looked at after it.
  const [writing, setWriting] = useState(0)

  const show = useCallback(
    (next: CheckoutPerson[]) => {
      const now = latest.current.persons
      const same = next.length === now.length && next.every((p, i) => p === now[i])
      if (same || next.length === 0) return
      latest.current = { ...latest.current, persons: next }
      dispatch({ type: "REPLACE_PERSONS", persons: next })
    },
    [dispatch],
  )

  const saveOnce = useCallback(
    async (checkoutId: string, given?: CheckoutPerson[]) => {
      const { persons, isAnonymous, save } = latest.current
      const local = given ?? persons
      const base = synced.current?.checkoutId === checkoutId ? synced.current : null
      // Closed or somebody else's by now: the screen has moved on.
      if (!base && !given) return
      const taken = new Map(
        [...edits.current].map(([id, fields]) => [id, new Set(fields)]),
      )
      let result: Merged | null = null
      dirty.current = false
      saving.current = true
      try {
        await save(checkoutId, (fresh, version) => {
          // Not seen yet (the server has just made it): the lines it has in
          // common with the screen are the screen's, the others are added.
          const before =
            base?.persons ??
            [...matchLines(fresh, local, [])].map(([line, mine]) => ({
              ...line,
              id: mine.id,
            }))
          const merged = mergeRoster(local, before, fresh, taken)
          const roster = rosterToSave(merged.persons, merged.synced, isAnonymous)
          const store =
            roster.length > 0 &&
            rosterSignature(roster) !== rosterSignature(fresh)
          result = {
            fresh,
            before,
            roster: store ? roster : merged.synced,
            since: store ? version + 1 : version,
          }
          return store ? roster : null
        })
      } catch (err) {
        if (err instanceof VisitClosedError) {
          // Nothing more to be saved: what is stored is how it ended.
          edits.current.clear()
          if (base && base === synced.current) show(base.persons)
        } else {
          dirty.current = true
        }
        throw err
      } finally {
        saving.current = false
      }
      const done = result as Merged | null
      if (!done || (base && base !== synced.current)) return
      const { persons: screen } = latest.current
      show(mergeRoster(screen, done.before, done.fresh, edits.current).persons)
      if (base) {
        base.persons = done.roster.map((p) => ({ ...p, lineId: lineIdOf(p) }))
        base.since = done.since
      }
      for (const [id, fields] of taken) {
        const here = screen.find((p) => p.id === id)
        const there = done.roster.find((p) => p.id === id)
        const left = edits.current.get(id)
        for (const field of fields) {
          if (!here || (there && valueOf(here, field) === valueOf(there, field))) {
            left?.delete(field)
          }
        }
        if (left?.size === 0) edits.current.delete(id)
      }
    },
    [show],
  )

  /** One after the other: each starts from what the one before stored.
   * Rejects when it failed. */
  const save = useCallback(
    (checkoutId: string, given?: CheckoutPerson[]): Promise<void> => {
      clearTimeout(timer.current)
      typing.current = false
      setWriting((n) => n + 1)
      const run = queue.current
        .then(() => saveOnce(checkoutId, given))
        .finally(() => setWriting((n) => n - 1))
      queue.current = run.catch(() => {})
      return run
    },
    [saveOnce],
  )

  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const now = synced.current
    if (!dirty.current || !now?.running) return
    const { persons, isAnonymous } = latest.current
    if (!saving.current) {
      const roster = rosterToSave(persons, now.persons, isAnonymous)
      if (roster.length === 0) return
      if (rosterSignature(roster) === rosterSignature(now.persons)) {
        dirty.current = false
        return
      }
    }
    save(now.checkoutId).catch(() => {})
  }, [save])

  useEffect(() => {
    if (!stored) {
      // Kept, the ids would make a visit started from another screen that
      // showed the same people look like one started here.
      if (synced.current) dispatch({ type: "RENEW_LINE_IDS" })
      synced.current = null
      edits.current.clear()
      dirty.current = false
      clearTimeout(timer.current)
      return
    }
    const now = synced.current
    if (now?.checkoutId !== stored.checkoutId) {
      synced.current = { ...stored, since: 0 }
      const { persons } = latest.current
      if (stored.persons.some((s) => persons.some((p) => s.lineId === lineIdOf(p)))) {
        // Just made from this very screen, which may have gone on since.
        const merged = mergeRoster(persons, [], stored.persons, edits.current)
        synced.current.persons = merged.synced
        show(merged.persons)
        return
      }
      if (stored.persons.length > 0) edits.current.clear()
      dirty.current = false
      show(stored.persons)
      return
    }
    now.running ||= stored.running
    // While a save is on its way nobody knows whether this is before or after
    // it. An older one would undo it on screen, and take its new persons for
    // somebody else's when it is back.
    if (saving.current || stored.version < now.since) return
    now.since = stored.version
    const who = (list: CheckoutPerson[]) => list.map((p) => p.lineId ?? "").join()
    if (
      rosterSignature(now.persons) === rosterSignature(stored.persons) &&
      who(now.persons) === who(stored.persons)
    ) {
      return
    }
    const merged = mergeRoster(
      latest.current.persons,
      now.persons,
      stored.persons,
      edits.current,
    )
    now.persons = merged.synced
    show(merged.persons)
  }, [stored, writing, show, dispatch])

  useEffect(() => {
    if (!dirty.current) return
    clearTimeout(timer.current)
    if (typing.current) timer.current = setTimeout(flush, TYPING_SAVE_DELAY_MS)
    else flush()
    // A checkout that has just arrived may be waiting for an edit, too.
  }, [persons, checkoutId, flush])
  useEffect(() => () => flush(), [flush])
  // What failed without a connection: once it is back.
  useEffect(() => {
    window.addEventListener("online", flush)
    return () => window.removeEventListener("online", flush)
  }, [flush])

  /** An edit that goes along with the next step's write. */
  const edit = useCallback(
    (action: PersonsAction) => {
      if (action.type === "UPDATE_PERSON") {
        const before = latest.current.persons
        const line = before.find((p) => p.id === action.id)
        const after = line && { ...line, ...action.updates }
        for (const field of FIELD_NAMES) {
          if (!line || !after || valueOf(line, field) === valueOf(after, field)) continue
          const fields = edits.current.get(action.id) ?? new Set()
          edits.current.set(action.id, fields.add(field))
        }
        // A save in this very tick must not miss it.
        latest.current = {
          ...latest.current,
          persons: personsReducer(before, action),
        }
      }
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
  const unsaved = useCallback(() => {
    const now = synced.current
    const { persons } = latest.current
    return (
      saving.current ||
      (!!now &&
        rosterSignature(persons) !== rosterSignature(now.persons) &&
        (dirty.current ||
          edits.current.size > 0 ||
          persons.some((p) => !now.persons.some((s) => s.id === p.id))))
    )
  }, [])

  /** Saves what can be saved, without waiting for a pause in typing. True:
   * everything on screen is stored. */
  const saveNow = useCallback(async (): Promise<boolean> => {
    const now = synced.current
    if (now?.running && unsaved()) {
      let timeout: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        save(now.checkoutId).catch(() => {}),
        new Promise((r) => (timeout = setTimeout(r, SAVE_NOW_TIMEOUT_MS))),
      ])
      clearTimeout(timeout)
    }
    return !unsaved()
  }, [save, unsaved])

  /** The screen shows this checkout's people, not yet or no longer another's. */
  const inStep = (checkoutId: string | null) =>
    !!checkoutId && synced.current?.checkoutId === checkoutId

  return { edit, editAndSave, save, saveNow, unsaved, inStep }
}
