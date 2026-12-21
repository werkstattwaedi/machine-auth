// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useLayoutEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { cn } from "@modules/lib/utils"

export const STAGE_WIDTH = 1280
export const STAGE_HEIGHT = 720

/**
 * Shows its children at kiosk size, shrunk to the width it is given — line
 * breaks and proportions are the kiosk's, not the container's. Only a picture
 * of the screen: nothing in it takes a click or the focus.
 */
export function ScaledStage({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setScale(el.clientWidth / STAGE_WIDTH)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return (
    <div
      ref={ref}
      inert
      data-testid="scaled-stage"
      className={cn("relative w-full overflow-hidden bg-background", className)}
      style={{ aspectRatio: `${STAGE_WIDTH} / ${STAGE_HEIGHT}` }}
    >
      <div
        className="absolute left-0 top-0 origin-top-left"
        style={{
          width: STAGE_WIDTH,
          height: STAGE_HEIGHT,
          transform: `scale(${scale})`,
        }}
      >
        {children}
      </div>
    </div>
  )
}
