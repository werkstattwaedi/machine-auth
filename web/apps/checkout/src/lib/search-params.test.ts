// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { defaultStringifySearch } from "@tanstack/react-router"
import { parseSearch } from "./search-params"

describe("parseSearch", () => {
  it.each(["1234567890123456", "12345678901234e5", "0000000000000001", "a1b2"])(
    "keeps a badge's %s as text, from its own link and from ours",
    (cmac) => {
      expect(parseSearch(`?cmac=${cmac}`)).toEqual({ cmac })
      expect(parseSearch(defaultStringifySearch({ cmac }))).toEqual({ cmac })
    },
  )

  it("still reads flags and other values", () => {
    expect(parseSearch("?kiosk&started=Zo%C3%AB&x=true")).toEqual({
      kiosk: "",
      started: "Zoë",
      x: true,
    })
  })
})
