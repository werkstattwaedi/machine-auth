// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  DEFAULT_GREETING_TINT,
  GREETING_LAYOUTS,
  fillGreeting,
  fillGreetingIllustration,
  type GreetingIllustration,
  type GreetingLayoutId,
  type GreetingText,
  type KioskGreeting,
} from "@oww/shared"

/** Texts and picture filled in, as the kiosk gets them. */
export function toKioskGreeting({
  layout,
  text,
  illustration,
  name,
  n,
  howto,
  countdownSeconds,
}: {
  layout: GreetingLayoutId
  /** With the stored placeholders. */
  text: GreetingText
  illustration: Pick<GreetingIllustration, "svg" | "tint"> | undefined
  name: string
  n: number
} & Pick<KioskGreeting, "howto" | "countdownSeconds">): KioskGreeting {
  const values = { name, n }
  return {
    layout,
    title: fillGreeting(text.title, values),
    line: fillGreeting(text.line, values),
    tiles: GREETING_LAYOUTS[layout].tiles
      ? (text.tiles ?? []).map((tile) => ({
          heading: fillGreeting(tile.heading, values),
          text: fillGreeting(tile.text, values),
        }))
      : null,
    illustrationSvg: illustration ? fillGreetingIllustration(illustration.svg, values) : null,
    tint: illustration?.tint ?? DEFAULT_GREETING_TINT,
    howto,
    countdownSeconds,
  }
}
