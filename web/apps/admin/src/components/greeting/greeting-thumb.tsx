// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useMemo } from "react"
import {
  DEFAULT_GREETING_TINT,
  fillGreetingIllustration,
  type GreetingIllustration,
} from "@oww/shared"
import { cn } from "@modules/lib/utils"
import { SAMPLE_NAME } from "@/lib/greeting-draft"
import { stillSvg, svgDataUrl } from "@/lib/still-svg"

/**
 * A picture on its wall colour, standing still until it is played. Always an
 * <img>: an uploaded SVG must never become part of the page.
 */
export function GreetingThumb({
  illustration,
  n = 50,
  play = null,
  className,
}: {
  illustration: Pick<GreetingIllustration, "svg" | "tint"> | undefined
  /** The number on a picture that carries one. */
  n?: number
  /** From `usePlayOnHover`; a new number starts the animation anew. */
  play?: number | null
  className?: string
}) {
  const svg = illustration?.svg
  const urls = useMemo(() => {
    if (!svg) return null
    const filled = fillGreetingIllustration(svg, { name: SAMPLE_NAME, n })
    return { still: svgDataUrl(stillSvg(filled)), moving: svgDataUrl(filled) }
  }, [svg, n])

  return (
    <span
      className={cn("block aspect-4/3 overflow-hidden rounded-md", className)}
      style={{ background: illustration?.tint ?? DEFAULT_GREETING_TINT }}
    >
      {urls && (
        <img
          alt=""
          draggable={false}
          className="block size-full"
          // Images of one URL share one running animation; the fragment gives
          // every play its own.
          src={play === null ? urls.still : `${urls.moving}#${play}`}
        />
      )}
    </span>
  )
}
