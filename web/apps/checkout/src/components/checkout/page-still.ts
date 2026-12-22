// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The kiosk's page is replaced while the greeting's wall lies in the badge
 * field (#872), and nobody should see it: the old page leaves a still of what
 * is on the screen, index.html puts it up before any code is there, and the new
 * page takes it down once it looks the same.
 *
 * Nothing in it is of the person whose session ends: by then the page looks
 * like the start screen, and the greeting itself is left out.
 */

import { settlesWithin } from "@modules/lib/settles-within"

/** Both also in index.html. */
export const STILL_KEY = "page-still"
export const STILL_ID = "page-still"

const REST_TIMEOUT_MS = 1_000
const WARM_TIMEOUT_MS = 1_500
const FONTS_TIMEOUT_MS = 1_000

/** The wall in, or on its way into, the badge field. */
const wallInField = () =>
  document.querySelector(
    '#root .gst-overlay:is([data-phase="leaving"], [data-phase="switching"])',
  )

/** Until the wall lies in the field and the next page can load quickly. */
export async function readyForStill(): Promise<void> {
  const wall = wallInField()
  if (!wall) return
  await Promise.all([atRest(wall), warmCache()])
}

/** Right before the page is replaced, after the wipe. */
export function leaveStill(): void {
  if (!wallInField()) return
  try {
    sessionStorage.setItem(STILL_KEY, stillOf(document.getElementById("root")!))
  } catch (err) {
    // Without it the page only blinks.
    console.error("Page still: not kept", err)
  }
}

function stillOf(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement
  copy
    .querySelectorAll(".gst-content, .gst-header, [data-sonner-toaster]")
    .forEach((el) => el.remove())
  copy.querySelectorAll("input").forEach((el) => el.removeAttribute("value"))
  const logo = root.querySelector<HTMLImageElement>("header img")
  copy.querySelectorAll("img").forEach((img) => inline(img, logo))
  // A dev server's styles; a build's are linked and there already. Without
  // their attributes, or Vite would take these for its own.
  const styles = [...document.querySelectorAll("head style")]
    .map((el) => `<style>${el.textContent}</style>`)
    .join("")
  return styles + copy.innerHTML
}

/** Loaded pictures come a moment after the first paint, written out ones with
 * it. */
function inline(img: HTMLImageElement, logo: HTMLImageElement | null): void {
  if (!logo?.naturalWidth || img.src !== logo.src) return
  const canvas = document.createElement("canvas")
  canvas.width = logo.naturalWidth
  canvas.height = logo.naturalHeight
  canvas.getContext("2d")?.drawImage(logo, 0, 0)
  img.src = canvas.toDataURL()
  img.decoding = "sync"
}

export function hasStill(): boolean {
  return document.getElementById(STILL_ID) !== null
}

/** The new page is drawn below it. */
export async function takeStillDown(): Promise<void> {
  const still = document.getElementById(STILL_ID)
  if (!still) return
  const logo = document.querySelector<HTMLImageElement>("#root header img")
  await settlesWithin(
    Promise.all([document.fonts?.ready, logo?.decode?.()]),
    FONTS_TIMEOUT_MS,
  )
  const root = document.getElementById("root")
  for (const animation of animationsIn(root)) {
    // What fades in on a new page is on the still already. A greeting that is
    // up by now goes on.
    const target = (animation.effect as KeyframeEffect | null)?.target
    if (!isLoop(animation) && !target?.closest(".gst-overlay")) {
      animation.finish()
    }
  }
  alignLoops(root)
  still.remove()
}

/** Loops run by the clock, so that they go on in the next page where they
 * stopped in this one. */
export function alignLoops(root: Element | null): void {
  for (const animation of animationsIn(root)) {
    const duration = Number(animation.effect?.getTiming().duration)
    if (isLoop(animation) && duration > 0) {
      animation.currentTime = Date.now() % duration
    }
  }
}

function animationsIn(root: Element | null): Animation[] {
  return root?.getAnimations?.({ subtree: true }) ?? []
}

function isLoop(animation: Animation): boolean {
  return animation.effect?.getTiming().iterations === Infinity
}

async function atRest(wall: Element): Promise<void> {
  const moving = animationsIn(wall).filter((animation) => !isLoop(animation))
  await settlesWithin(
    Promise.allSettled(moving.map((animation) => animation.finished)),
    REST_TIMEOUT_MS,
  )
}

/** The wipe empties the cache too: the build's files, the fonts and the logo
 * are fetched while the start screen is still there to look at. */
async function warmCache(): Promise<void> {
  const files = performance
    .getEntriesByType("resource")
    .map(({ name }) => name)
    .filter((url) => /\/assets\/|\/logo_oww|\/\/fonts\.g/.test(url))
  await settlesWithin(
    Promise.allSettled(
      [...new Set(files)].map(async (url) => {
        const answer = await fetch(url)
        await answer.arrayBuffer()
      }),
    ),
    WARM_TIMEOUT_MS,
  )
}
