// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GREETING_WALL_TIMING } from "@modules/components/greeting/greeting-wall"
import { GreetingActions } from "./greeting-actions"

const ARRIVAL = GREETING_WALL_TIMING.greeting
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms))

function setup(countdownSeconds: 5 | 8 | null) {
  const onStart = vi.fn()
  const onCancel = vi.fn()
  const onToVisit = vi.fn()
  const onStop = vi.fn()
  const ui = (busy = false) => (
    <GreetingActions
      countdownSeconds={countdownSeconds}
      onStart={onStart}
      onCancel={onCancel}
      onToVisit={onToVisit}
      onStop={onStop}
      busy={busy}
    />
  )
  const { rerender } = render(ui())
  // First to last: cancel, to the visit (not on a first badge), start.
  const buttons = screen.getAllByRole("button")
  return { onStart, onCancel, onToVisit, onStop, buttons, start: buttons.at(-1)!, rerender, ui }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  document.body.innerHTML = ""
  vi.useRealTimers()
})

describe("GreetingActions", () => {
  it.each([5, 8] as const)("starts by itself after %i s, once", (seconds) => {
    const { onStart, onStop } = setup(seconds)
    advance(ARRIVAL + seconds * 1000 - 1)
    expect(onStart).not.toHaveBeenCalled()
    advance(60_000)
    expect(onStart).toHaveBeenCalledOnce()
    expect(onStop).not.toHaveBeenCalled()
  })

  it("never starts by itself on a first badge", () => {
    const { onStart, start } = setup(null)
    advance(60_000)
    expect(onStart).not.toHaveBeenCalled()
    expect(screen.queryByTestId("auto-action-progress")).toBeNull()
    fireEvent.click(start)
    expect(onStart).toHaveBeenCalledOnce()
  })

  it.each([
    ["a click anywhere", () => fireEvent.pointerDown(document.body)],
    ["a key press", () => fireEvent.keyDown(document.body, { key: "a" })],
  ])("%s stops it for good and holds the fill", (_, touch) => {
    const { onStart, onStop, start } = setup(5)
    advance(2_000)
    expect(start).toHaveAttribute("data-countdown", "running")
    touch()
    advance(60_000)
    expect(onStart).not.toHaveBeenCalled()
    expect(onStop).toHaveBeenCalledOnce()
    expect(start).not.toHaveAttribute("data-countdown")
    expect(
      screen.getByTestId("auto-action-progress").style.animationPlayState,
    ).toBe("paused")
  })

  it("a touch while the screen is still arriving counts", () => {
    const { onStart } = setup(5)
    advance(ARRIVAL / 2)
    fireEvent.pointerDown(document.body)
    advance(60_000)
    expect(onStart).not.toHaveBeenCalled()
  })

  it("a dialog stops it", async () => {
    const { onStart, onStop } = setup(5)
    await act(async () => {
      const dialog = document.createElement("div")
      dialog.setAttribute("role", "alertdialog")
      document.body.append(dialog)
    })
    advance(60_000)
    expect(onStop).toHaveBeenCalledOnce()
    expect(onStart).not.toHaveBeenCalled()
  })

  it("a scroll does not stop it", () => {
    const { onStart } = setup(5)
    fireEvent.scroll(window)
    advance(ARRIVAL + 5_000)
    expect(onStart).toHaveBeenCalledOnce()
  })

  it("the pressed button starts at once, and again after a failure", () => {
    const { onStart, start, rerender, ui } = setup(5)
    fireEvent.pointerDown(start)
    fireEvent.click(start)
    expect(onStart).toHaveBeenCalledOnce()

    rerender(ui(true))
    fireEvent.click(start)
    expect(onStart).toHaveBeenCalledOnce()

    rerender(ui(false))
    advance(60_000)
    fireEvent.click(start)
    expect(onStart).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["cancel", 0],
    ["to the visit", 1],
  ])("%s leads away without starting", (_name, index) => {
    const { onStart, onCancel, onToVisit, buttons } = setup(5)
    fireEvent.pointerDown(buttons[index])
    fireEvent.click(buttons[index])
    advance(60_000)
    expect(onCancel).toHaveBeenCalledTimes(index === 0 ? 1 : 0)
    expect(onToVisit).toHaveBeenCalledTimes(index === 1 ? 1 : 0)
    expect(onStart).not.toHaveBeenCalled()
  })

  it("a first badge can only be started or put away", () => {
    const { onCancel, buttons } = setup(null)
    expect(buttons).toHaveLength(2)
    fireEvent.click(buttons[0])
    expect(onCancel).toHaveBeenCalledOnce()
  })
})
