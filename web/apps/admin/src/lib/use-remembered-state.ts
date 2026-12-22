// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"

const remembered = new Map<string, unknown>()

/**
 * `useState` that survives leaving the page: filters and preview fields are
 * still there after a look into one of the greetings. Gone on reload.
 */
export function useRememberedState<T>(key: string, initial: () => T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() =>
    remembered.has(key) ? (remembered.get(key) as T) : initial(),
  )
  return [
    value,
    (next) => {
      remembered.set(key, next)
      setValue(next)
    },
  ]
}
