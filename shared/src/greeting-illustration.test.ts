// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { fillGreetingIllustration } from "./greeting-illustration"

const fill = (svg: string, name = "Lena", n = 50) => fillGreetingIllustration(svg, { name, n })

describe("fillGreetingIllustration", () => {
  it("fills text nodes, nested tspans included", () => {
    expect(fill('<svg><text x="1">{n}</text><text>Hoi <tspan>{name}</tspan>!</text></svg>')).toBe(
      '<svg><text x="1">50</text><text>Hoi <tspan>Lena</tspan>!</text></svg>'
    )
  })

  it("leaves everything outside of text nodes alone", () => {
    const svg =
      "<svg><style>.a{n}</style><!-- <text>{n}</text> --><title>{n}</title>" +
      '<text data-a="{n}>" x=\'{n}\'/><g>{n}</g><textPath>{n}</textPath></svg>'
    expect(fill(svg)).toBe(svg)
  })

  it("escapes the name", () => {
    expect(fill("<text>{name}</text>", `<b a="1">&'\u0000`)).toBe(
      "<text>&lt;b a=&quot;1&quot;&gt;&amp;&apos;</text>"
    )
    expect(fill("<text>{name}</text>", "$& $1")).toBe("<text>$&amp; $1</text>")
  })
})
