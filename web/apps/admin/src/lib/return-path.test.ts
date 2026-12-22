// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  forgetReturnPath,
  recallReturnPath,
  rememberReturnPath,
  safeReturnPath,
} from "./return-path"

describe("safeReturnPath", () => {
  it("accepts a page of this app", () => {
    expect(safeReturnPath("/connect/abc-123")).toBe("/connect/abc-123")
    expect(safeReturnPath("/users/x?tab=badges")).toBe("/users/x")
  })

  it.each([
    "https://evil.example/x",
    "//evil.example/x",
    "/\\evil.example",
    "/\t/evil.example",
    "/x/..//evil.example",
    "/x/%2e%2e//evil.example",
    "javascript:alert(1)",
    "users",
    "/",
    "",
    7,
    undefined,
  ])("refuses %j", (raw) => {
    expect(safeReturnPath(raw)).toBeUndefined()
  })

  it("never returns to a sign-in page, which would loop", () => {
    expect(safeReturnPath("/login")).toBeUndefined()
    expect(safeReturnPath("/login/verify")).toBeUndefined()
    expect(safeReturnPath("/link-account")).toBeUndefined()
    expect(safeReturnPath("/login-help")).toBe("/login-help")
  })
})

describe("the remembered page", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    window.localStorage.clear()
  })

  it("survives until it is forgotten", () => {
    rememberReturnPath("/connect/abc")
    expect(recallReturnPath()).toBe("/connect/abc")
    forgetReturnPath()
    expect(recallReturnPath()).toBeUndefined()
  })

  it("runs out", () => {
    rememberReturnPath("/connect/abc")
    vi.advanceTimersByTime(16 * 60_000)
    expect(recallReturnPath()).toBeUndefined()
  })

  it("is checked again when read", () => {
    window.localStorage.setItem(
      "oww.admin.returnPath",
      JSON.stringify({ path: "//evil.example", at: Date.now() }),
    )
    expect(recallReturnPath()).toBeUndefined()
    window.localStorage.setItem("oww.admin.returnPath", "{")
    expect(recallReturnPath()).toBeUndefined()
  })
})
