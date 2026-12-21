// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * CancelVisitButton — once something is recorded it can't be pressed, yet its
 * reason must be readable by hover, keyboard focus and tap (CHK-58).
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { CancelVisitButton } from "./cancel-visit-button"

afterEach(cleanup)

function setup(recorded: boolean | null) {
  const onCancel = vi.fn()
  render(<CancelVisitButton recorded={recorded} onCancel={onCancel} className="" />)
  return { onCancel, button: screen.getByTestId("cancel-visit") }
}

describe("CancelVisitButton", () => {
  it("nothing recorded: asks to cancel", () => {
    const { onCancel, button } = setup(false)
    fireEvent.click(button)
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it.each([
    ["hover", (b: HTMLElement) => fireEvent.pointerMove(b, { pointerType: "mouse" })],
    ["keyboard focus", (b: HTMLElement) => fireEvent.focus(b)],
    [
      "tap",
      (b: HTMLElement) => {
        fireEvent.pointerDown(b, { pointerType: "touch" })
        fireEvent.pointerUp(b, { pointerType: "touch" })
        fireEvent.click(b)
      },
    ],
  ])("something recorded: %s shows the reason and cancels nothing", async (_n, act) => {
    const { onCancel, button } = setup(true)
    expect(screen.queryByRole("tooltip")).toBeNull()
    act(button)
    expect(await screen.findByRole("tooltip")).toBeTruthy()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it("stays focusable and is announced as disabled with its reason", () => {
    const { button } = setup(true)
    expect(button).toHaveProperty("disabled", false)
    expect(button.getAttribute("aria-disabled")).toBe("true")
    const reason = document.getElementById(button.getAttribute("aria-describedby")!)
    expect(reason?.textContent).toBeTruthy()
  })
})
