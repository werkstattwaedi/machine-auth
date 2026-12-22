// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Keeps toasts off the buttons at the bottom of the screen. Footers differ in
 * height (their buttons wrap or stack on a phone), so whatever must stay free
 * is measured while it is mounted, and the toasts stand above the tallest.
 */

const GAP = 16
/** Below a sticky footer once the page is scrolled to its end (its py-6). */
const PAGE_PADDING = 24

/** For <Toaster>: where the toasts stand, and sonner's own place otherwise. */
export const TOASTS_ABOVE_FOOTER = {
  offset: { bottom: "var(--toast-bottom, 24px)" },
  mobileOffset: { bottom: "var(--toast-bottom, 16px)" },
}

/** What must stay free, with its reach from the bottom of the screen. */
const reaches = new Map<HTMLElement, number>()

function place() {
  const root = document.documentElement.style
  if (reaches.size === 0) root.removeProperty("--toast-bottom")
  else {
    root.setProperty("--toast-bottom", `${Math.max(...reaches.values()) + GAP}px`)
  }
}

/** A ref for an element that ends up to `below` px above the screen's bottom.
 * Create it once per use, not in render. */
export function toastsAbove(below: number) {
  return (el: HTMLElement | null) => {
    if (!el) return
    const measure = () => {
      reaches.set(el, el.offsetHeight + below)
      place()
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => {
      observer.disconnect()
      reaches.delete(el)
      place()
    }
  }
}

/** The ref of every page's `sticky bottom-0` footer. */
export const toastsAboveFooter = toastsAbove(PAGE_PADDING)
