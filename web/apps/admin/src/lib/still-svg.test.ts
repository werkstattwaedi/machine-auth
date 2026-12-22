// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { stillSvg } from "./still-svg"

describe("stillSvg", () => {
  it("adds its style as the last child, so that it wins", () => {
    const still = stillSvg("<svg><style>a{}</style><g/></svg>\n")
    expect(still).toMatch(/<g\/><style>.*<\/style><\/svg>\n$/)
    const doc = new DOMParser().parseFromString(still, "image/svg+xml")
    expect(doc.querySelector("parsererror")).toBeNull()
  })

  it("leaves a file alone that it can't extend", () => {
    expect(stillSvg("<svg/>")).toBe("<svg/>")
  })
})
