// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  forgetWaitingForTest,
  untilServerReachable,
} from "@modules/lib/server-reachable"
import { OfflineCover } from "./offline-cover"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it("nothing but the cover can be reached, also not what opens later", async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")))
  const dialog = document.body.appendChild(document.createElement("div"))
  render(<OfflineCover />)
  await act(async () => {
    void untilServerReachable()
    await new Promise((resolve) => setTimeout(resolve))
  })
  const cover = screen.getByTestId("offline-cover")
  const late = document.body.appendChild(document.createElement("div"))
  await act(async () => {})
  for (const el of [dialog, late]) expect(el.hasAttribute("inert")).toBe(true)
  expect(cover.hasAttribute("inert")).toBe(false)
  expect(document.activeElement).toBe(cover)
  act(() => forgetWaitingForTest())
  expect(screen.queryByTestId("offline-cover")).toBeNull()
  for (const el of [dialog, late]) expect(el.hasAttribute("inert")).toBe(false)
})
