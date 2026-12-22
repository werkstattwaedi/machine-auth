// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"

let plays = 0

/** Handlers for whatever is hovered or focused, and the thumbnail's `play`. */
export function usePlayOnHover() {
  const [play, setPlay] = useState<number | null>(null)
  const start = () => setPlay((running) => running ?? ++plays)
  const stop = () => setPlay(null)
  return {
    play,
    handlers: {
      onMouseEnter: start,
      onMouseLeave: stop,
      onFocus: start,
      onBlur: stop,
    },
  }
}
