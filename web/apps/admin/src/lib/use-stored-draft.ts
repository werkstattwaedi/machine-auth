// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"

/** Content as one string; key order is not content (Firestore sorts keys). */
function contentKey(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  )
}

export interface StoredDraft<T> {
  draft: T
  setDraft: (draft: T) => void
  /** Differs from what was stored when the editing began. */
  dirty: boolean
  /** The stored content changed under unsaved edits: saving would undo it. */
  conflict: boolean
  /** Drop the own edits for what is stored now. */
  takeStored: () => void
  /** The draft is what is stored now. */
  markSaved: () => void
  /** Counts up when the draft was replaced from outside; use as a React key. */
  epoch: number
}

/**
 * Form state over a doc other admins may edit at the same time: without own
 * edits the form follows the stored doc, with own edits it reports the
 * conflict. `saving` keeps the snapshot of our own save from looking like
 * somebody else's.
 */
export function useStoredDraft<T>(
  stored: T | undefined,
  initial: T,
  saving = false,
): StoredDraft<T> {
  const [draft, setDraft] = useState(initial)
  const [base, setBase] = useState(() => contentKey(initial))
  // The stored content already dealt with. Apart from `base`, because after a
  // save the old doc may still be the latest snapshot for a moment.
  const [seen, setSeen] = useState(() => contentKey(initial))
  const [epoch, setEpoch] = useState(0)

  const draftKey = contentKey(draft)
  const storedKey = stored === undefined ? seen : contentKey(stored)
  const dirty = draftKey !== base
  const changed = storedKey !== seen

  const adopt = () => {
    if (stored === undefined) return
    setSeen(storedKey)
    setBase(storedKey)
    if (storedKey !== draftKey) {
      setDraft(stored)
      setEpoch((e) => e + 1)
    }
  }
  if (changed && (!dirty || storedKey === draftKey)) adopt()

  return {
    draft,
    setDraft,
    dirty,
    conflict: changed && dirty && storedKey !== draftKey && !saving,
    takeStored: adopt,
    markSaved: () => setBase(draftKey),
    epoch,
  }
}
