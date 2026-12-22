// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { defaultParseSearch, parseSearchWith } from "@tanstack/react-router"

/** Exactly what stands in the address, unless it is JSON of another kind. */
const parseValues = parseSearchWith((text) => {
  const value: unknown = JSON.parse(text)
  return typeof value === "number" ? text : value
})

/**
 * The router's search parser, except that a number stays the text it is in the
 * address. A tag's link is written by the badge itself, and about one `cmac`
 * in a thousand looks like a number ("1234567890123456", "12345678901234e5"):
 * the route would refuse it, and its digits could be lost. No route here has a
 * numeric parameter.
 */
export const parseSearch: typeof defaultParseSearch = (search) =>
  Object.fromEntries(
    Object.entries(parseValues(search)).map(([key, value]) => [
      key,
      // The router's decoder turns a plain number into one by itself, though
      // only where that loses nothing.
      typeof value === "number" ? String(value) : value,
    ]),
  )
