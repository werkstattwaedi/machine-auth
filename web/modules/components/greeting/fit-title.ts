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
  min = TITLE_MIN_SIZE,
): number | null {
  for (let size = max; size >= min; size -= STEP) {
    if (fits(size)) return size
  }
  return null
}

/** Whether the title and the line, which are centred and would overflow
 * unseen, have room, and the line isn't cut short by its clamp. */
function hasRoom(box: Element | null): boolean {
  const first = box?.firstElementChild
  const last = box?.lastElementChild
  if (!(first instanceof HTMLElement && last instanceof HTMLElement)) return true
  // Not the bounding boxes: the editor's preview is scaled down.
  const height = last.offsetTop + last.offsetHeight - first.offsetTop
  const cut = last !== first && last.scrollHeight > last.clientHeight + 1
  return height <= box!.clientHeight && !cut
}

/** Smaller than this, three lines read better than two. */
const TWO_LINES_MIN_SIZE = 44

/**
 * Shrinks a title until it stands on two lines without breaking a word, or on
 * three if two would make it small — always with room for what is below it.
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
      const fitsOn = (lines: number) => (candidate: number) => {
        el.style.setProperty("--title-size", String(candidate))
        const lineHeight = parseFloat(getComputedStyle(el).lineHeight)
        // Half a line of slack: rounded pixels must not read as another line.
        return (
          !(el.scrollHeight > lineHeight * (lines + 0.5)) &&
          el.scrollWidth <= el.clientWidth &&
          hasRoom(el.parentElement)
        )
      }
      const size =
        largestFittingSize(maxSize, fitsOn(2), TWO_LINES_MIN_SIZE) ??
        largestFittingSize(maxSize, fitsOn(3))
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
