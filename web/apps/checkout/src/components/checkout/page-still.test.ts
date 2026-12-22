// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import {
  leaveStill,
  readyForStill,
  STILL_ID,
  STILL_KEY,
  takeStillDown,
} from "./page-still"

function page(phase: string) {
  document.body.innerHTML = `<div id="root">
    <p>start screen</p><input value="typed" />
    <div class="gst-overlay" data-phase="${phase}">
      <div class="gst-wall"></div>
      <div class="gst-header">Lena Muster</div>
      <div class="gst-content">Hoi Lena</div>
    </div></div>`
}

afterEach(() => {
  document.body.innerHTML = ""
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

describe("the still a page leaves of itself", () => {
  it.each(["leaving", "switching"])("%s: the screen, nothing of the person", async (phase) => {
    page(phase)
    vi.stubGlobal("fetch", vi.fn())
    await readyForStill()
    leaveStill()
    const kept = sessionStorage.getItem(STILL_KEY)!
    expect(kept).toContain("start screen")
    expect(kept).toContain("gst-wall")
    expect(kept).not.toMatch(/Lena|typed/)
  })

  it.each(["idle", "greeting", "visit"])("none during %s", (phase) => {
    page(phase)
    leaveStill()
    expect(sessionStorage.getItem(STILL_KEY)).toBeNull()
  })

  it("doesn't stop the page from being replaced", () => {
    page("leaving")
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full")
    })
    expect(leaveStill).not.toThrow()
    vi.restoreAllMocks()
  })

  it("is taken down by the next page", async () => {
    document.body.innerHTML = `<div id="root"></div><div id="${STILL_ID}"></div>`
    await takeStillDown()
    expect(document.getElementById(STILL_ID)).toBeNull()
  })
})
