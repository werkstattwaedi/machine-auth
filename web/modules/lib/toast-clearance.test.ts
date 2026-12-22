// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { toastsAbove, toastsAboveFooter } from "./toast-clearance"

let resized: Array<() => void> = []
vi.stubGlobal(
  "ResizeObserver",
  class {
    constructor(callback: () => void) {
      resized.push(callback)
    }
    observe() {}
    disconnect() {}
  },
)

const bottom = () =>
  document.documentElement.style.getPropertyValue("--toast-bottom")

function footer(height: number) {
  const el = document.createElement("div")
  const box = { height }
  Object.defineProperty(el, "offsetHeight", { get: () => box.height })
  return { el, box }
}

afterEach(() => {
  resized = []
})

describe("toastsAbove", () => {
  it("stands above the tallest of what is mounted, and goes back after", () => {
    const low = toastsAboveFooter(footer(57).el)!
    expect(bottom()).toBe("97px")
    const high = toastsAbove(96)(footer(56).el)!
    expect(bottom()).toBe("168px")
    low()
    expect(bottom()).toBe("168px")
    high()
    expect(bottom()).toBe("")
  })

  it("follows a footer whose buttons wrap", () => {
    const { el, box } = footer(57)
    const unmount = toastsAboveFooter(el)!
    box.height = 113
    resized[0]()
    expect(bottom()).toBe("153px")
    unmount()
  })
})
