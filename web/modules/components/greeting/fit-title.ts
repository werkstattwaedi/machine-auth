// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useLayoutEffect } from "react"
import type { RefObject } from "react"

/** Below this the greeting no longer reads from across the room; a title that
 * still doesn't fit is broken inside a word instead. */
export const TITLE_MIN_SIZE = 32
const STEP = 2

/** The largest size from `max` down to the minimum that `fits`, or null. */
export function largestFittingSize(
  max: number,
  fits: (size: number) => boolean,
): number | null {
  for (let size = max; size >= TITLE_MIN_SIZE; size -= STEP) {
    if (fits(size)) return size
  }
  return null
}

/**
 * Shrinks a title until it stands on two lines without breaking a word.
 * Writes `--title-size` (in stage units) on the element itself instead of
 * going through React state: it has to settle before the first paint, and
 * again when the web font arrives or the window changes.
 */
export function useFittedTitle(
  ref: RefObject<HTMLElement | null>,
  text: string,
  maxSize: number,
) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    const fit = () => {
      el.style.overflowWrap = "normal"
      const size = largestFittingSize(maxSize, (candidate) => {
        el.style.setProperty("--title-size", String(candidate))
        const lineHeight = parseFloat(getComputedStyle(el).lineHeight)
        // Half a line of slack: rounded pixels must not read as a third line.
        const twoLines = !(el.scrollHeight > lineHeight * 2.5)
        return twoLines && el.scrollWidth <= el.clientWidth
      })
      if (size === null) el.style.overflowWrap = "anywhere"
    }

    fit()
    let current = true
    // Bitter is wider than its fallback, so the first measurement can be off.
    void document.fonts?.ready.then(() => {
      if (current) fit()
    })
    const box = el.parentElement
    const observer = new ResizeObserver(fit)
    if (box) observer.observe(box)
    return () => {
      current = false
      observer.disconnect()
    }
  }, [ref, text, maxSize])
}
