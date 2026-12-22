// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createRef } from "react"
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { KioskGreeting } from "@oww/shared"
import { largestFittingSize, TITLE_MIN_SIZE } from "./fit-title"
import { greetingButtonLabels } from "./greeting-buttons"
import { GreetingStage } from "./greeting-stage"
import {
  GREETING_WALL_TIMING,
  GreetingWall,
  type GreetingWallProps,
} from "./greeting-wall"

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'

const greeting = (over: Partial<KioskGreeting> = {}): KioskGreeting => ({
  layout: "standard",
  title: "title-a",
  line: "line-a",
  tiles: null,
  illustrationSvg: SVG,
  tint: "#f6edd8",
  howto: null,
  countdownSeconds: 5,
  ...over,
})
const tiles = ["one", "two", "three"].map((heading) => ({
  heading,
  text: `${heading}-text`,
}))

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("largestFittingSize", () => {
  it("keeps the full size when it fits", () => {
    expect(largestFittingSize(66, () => true)).toBe(66)
  })
  it("takes the first size that fits", () => {
    expect(largestFittingSize(66, (size) => size <= 45)).toBe(44)
  })
  it("gives up below the minimum", () => {
    const tried: number[] = []
    expect(
      largestFittingSize(54, (size) => {
        tried.push(size)
        return false
      }),
    ).toBeNull()
    expect(Math.min(...tried)).toBe(TITLE_MIN_SIZE)
  })
})

describe("GreetingStage", () => {
  it("has the title as its main heading", () => {
    render(<GreetingStage greeting={greeting()} />)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("title-a")
  })

  it("shows the picture only as an image, never as markup", () => {
    const { container } = render(<GreetingStage greeting={greeting()} />)
    const img = container.querySelector(".gst-art img")!
    expect(img.getAttribute("src")).toContain(
      `data:image/svg+xml,${encodeURIComponent(SVG)}`,
    )
    expect(img).toHaveAttribute("alt", "")
    expect(container.querySelector("script")).toBeNull()
  })

  it("restarts the picture on every mount", () => {
    const src = () => {
      const { container, unmount } = render(
        <GreetingStage greeting={greeting()} />,
      )
      const value = container.querySelector(".gst-art img")!.getAttribute("src")
      unmount()
      return value
    }
    expect(src()).not.toBe(src())
  })

  it("leaves the picture out when there is none", () => {
    const { container } = render(
      <GreetingStage greeting={greeting({ illustrationSvg: null })} />,
    )
    expect(container.querySelector(".gst-art")).toBeNull()
  })

  it("hangs pennants only in the layout wimpel", () => {
    const { rerender } = render(<GreetingStage greeting={greeting()} />)
    expect(screen.queryByTestId("greeting-pennants")).toBeNull()
    rerender(<GreetingStage greeting={greeting({ layout: "wimpel" })} />)
    expect(screen.getByTestId("greeting-pennants")).toBeInTheDocument()
  })

  it("shows tiles only in the layout steps, in place of the howto", () => {
    const { rerender } = render(
      <GreetingStage greeting={greeting({ tiles, howto: "howto-text" })} />,
    )
    expect(screen.queryByText("one-text")).toBeNull()
    expect(screen.getByText("howto-text")).toBeInTheDocument()

    rerender(
      <GreetingStage
        greeting={greeting({ layout: "steps", tiles, howto: "howto-text" })}
      />,
    )
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(3)
    expect(screen.queryByText("howto-text")).toBeNull()
  })
})

describe("greetingButtonLabels", () => {
  it("offers other buttons on a first badge", () => {
    expect(greetingButtonLabels(null)).not.toEqual(greetingButtonLabels(5))
    expect(greetingButtonLabels(8)).toEqual(greetingButtonLabels(5))
  })
})

describe("GreetingWall", () => {
  const field = createRef<HTMLElement>()
  const wall = (over: Partial<GreetingWallProps>) => (
    <GreetingWall
      phase="idle"
      greeting={null}
      greetingKey="1"
      field={field}
      footer={<button>go</button>}
      {...over}
    />
  )

  it("shows nothing of the greeting before it begins", () => {
    render(wall({ phase: "loading", greeting: greeting() }))
    expect(screen.queryByText("title-a")).toBeNull()
    expect(screen.getByRole("status")).not.toBeEmptyDOMElement()
  })

  it("lays the wall on the badge field, relative to the overlay", () => {
    const el = document.createElement("div")
    el.style.borderTopLeftRadius = "4px"
    el.getBoundingClientRect = () => new DOMRect(683, 330, 433, 172)
    render(wall({ phase: "loading", field: { current: el } }))
    const style = screen.getByTestId("greeting-wall").style
    expect(style.getPropertyValue("--field-left")).toBe("683px")
    expect(style.getPropertyValue("--field-top")).toBe("330px")
    expect(style.getPropertyValue("--field-width")).toBe("433px")
    expect(style.getPropertyValue("--field-height")).toBe("172px")
    expect(style.getPropertyValue("--field-radius")).toBe("4px")
  })

  it("puts the picture in once the wall is on its way", () => {
    const { container } = render(
      wall({ phase: "greeting", greeting: greeting() }),
    )
    expect(container.querySelector(".gst-art img")).toBeNull()
    act(() => vi.advanceTimersByTime(GREETING_WALL_TIMING.artDelay))
    expect(container.querySelector(".gst-art img")).not.toBeNull()
  })

  it("takes the greeting back into the field, inert, for the next badge", () => {
    const el = document.createElement("div")
    el.getBoundingClientRect = () => new DOMRect(683, 330, 433, 172)
    const { container, rerender } = render(
      wall({ phase: "greeting", greeting: greeting() }),
    )
    const content = () => container.querySelector(".gst-content")
    expect(content()).not.toHaveAttribute("inert")

    // The caller may have dropped it already.
    rerender(
      wall({ phase: "switching", greeting: null, field: { current: el }, startedBy: "Ada" }),
    )
    expect(content()).toHaveAttribute("inert")
    expect(screen.getByText("title-a")).toBeInTheDocument()
    expect(
      screen.getByTestId("greeting-wall").style.getPropertyValue("--field-top"),
    ).toBe("330px")
    expect(screen.getByRole("status")).toHaveTextContent("Ada")
  })

  it("mounts the footer anew for every tap", () => {
    const same = greeting()
    const { rerender } = render(wall({ phase: "greeting", greeting: same }))
    const before = screen.getByText("go")
    rerender(wall({ phase: "greeting", greeting: same, greetingKey: "2" }))
    expect(screen.getByText("go")).not.toBe(before)
  })

  it.each(["greeting", "leaving", "visit", "card"] as const)(
    "reports the end of %s once",
    (phase) => {
      const onPhaseEnd = vi.fn()
      render(wall({ phase, greeting: greeting(), onPhaseEnd }))
      act(() => vi.advanceTimersByTime(GREETING_WALL_TIMING[phase] - 1))
      expect(onPhaseEnd).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(5_000))
      expect(onPhaseEnd.mock.calls).toEqual([[phase]])
    },
  )

  it("lands on the person's card when a visit is running", () => {
    const card = document.createElement("div")
    card.getBoundingClientRect = () => new DOMRect(20, 300, 950, 90)
    const { rerender } = render(wall({ phase: "loading" }))
    rerender(wall({ phase: "card", card: { current: card } }))
    const root = screen.getByTestId("greeting-wall")
    expect(root.style.getPropertyValue("--field-top")).toBe("300px")
    expect(root.dataset.via).toBe("loading")
  })
})
