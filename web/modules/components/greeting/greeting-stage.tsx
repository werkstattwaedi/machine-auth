// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The kiosk's greeting screen (#872), drawn at 1280x720 and fitted by CSS into
 * whatever box it is given. Knows nothing about visits, routes or countdowns:
 * the kiosk puts its buttons into `footer`, the admin editor shows the same
 * stage in a `ScaledStage`.
 */

import { Fragment, useEffect, useRef, useState } from "react"
import type { CSSProperties, ReactNode } from "react"
import { Check } from "lucide-react"
import type { KioskGreeting } from "@oww/shared"
import { AppHeader } from "@modules/components/app-header/app-header"
import { toastsAbove } from "@modules/lib/toast-clearance"
import { useFittedTitle } from "./fit-title"
import { Pennants } from "./pennants"
import "./greeting-stage.css"

export interface GreetingContentProps {
  greeting: KioskGreeting
  /** The buttons, right-aligned on the bench. */
  footer?: ReactNode
  /** One line on the bench, e.g. whose visit a second badge has just started. */
  notice?: ReactNode
}

export interface GreetingStageProps extends GreetingContentProps {
  /** Right side of the header bar (the kiosk's account menu). */
  menu?: ReactNode
}

/** The finished screen, without any transition. */
export function GreetingStage({ menu, ...content }: GreetingStageProps) {
  return (
    <div className="gst" style={tintStyle(content.greeting)}>
      <div className="gst-bench" />
      <div className="gst-wall" />
      <GreetingContent {...content} />
      <GreetingHeader menu={menu} />
    </div>
  )
}

export function tintStyle(
  greeting: Pick<KioskGreeting, "tint"> | null,
): CSSProperties {
  return greeting ? ({ "--tint": greeting.tint } as CSSProperties) : {}
}

export function GreetingHeader({ menu }: { menu?: ReactNode }) {
  return (
    <div className="gst-header">
      <AppHeader
        width="centered"
        transparent
        menu={menu && <div className="gst-menu">{menu}</div>}
      />
    </div>
  )
}

/** «Guete Morge, Lena!»: a line break goes after the comma if it can. Without
 * one it may still fall anywhere between the words. */
function titleParts(title: string): ReactNode {
  const parts = title.split(/(?<=,) /)
  if (parts.length === 1) return title
  return parts.map((part, index) => (
    <Fragment key={index}>
      {index > 0 && " "}
      <span className="gst-title-part">{part}</span>
    </Fragment>
  ))
}

/** The stage's footer ends at the bottom of the screen. */
const toastsAboveActions = toastsAbove(0)

/** Everything of one greeting that stands on the wall and the bench. */
export function GreetingContent({
  greeting,
  footer,
  notice,
  artDelayMs = 0,
  inert = false,
}: GreetingContentProps & { artDelayMs?: number; inert?: boolean }) {
  const { layout, title, line, howto, illustrationSvg } = greeting
  const tiles = layout === "steps" ? greeting.tiles : null
  const titleRef = useRef<HTMLHeadingElement>(null)
  useFittedTitle(titleRef, title, layout === "steps" ? 54 : 66)

  return (
    <div className="gst-content" data-layout={layout} inert={inert}>
      {layout === "wimpel" && <Pennants />}
      {illustrationSvg && (
        <Illustration svg={illustrationSvg} delayMs={artDelayMs} />
      )}
      <div className="gst-text">
        <h1 ref={titleRef} className="gst-title">
          {titleParts(title)}
        </h1>
        {line && <p className="gst-line">{line}</p>}
      </div>
      {/* The tiles are the explanation; the newcomers' line would repeat it. */}
      {tiles ? (
        <div className="gst-tiles">
          {tiles.map((tile, index) => (
            <div key={index} className="gst-tile">
              <h2>{tile.heading}</h2>
              <p>{tile.text}</p>
            </div>
          ))}
        </div>
      ) : (
        howto && <p className="gst-howto">{howto}</p>
      )}
      {notice && (
        <div className="gst-notice" role="status">
          <Check aria-hidden strokeWidth={3.5} />
          <span>{notice}</span>
        </div>
      )}
      {footer && (
        <div ref={toastsAboveActions} className="gst-footer">
          {footer}
        </div>
      )}
    </div>
  )
}

let mounts = 0

/**
 * The picture as an <img>: an uploaded SVG must never become part of the page
 * (no scripts, no styles leaking out). Its animation starts when it loads, so
 * it is put in only after `delayMs`, once the wall is there to stand on.
 */
function Illustration({ svg, delayMs }: { svg: string; delayMs: number }) {
  const [due, setDue] = useState(delayMs === 0)
  // Browsers share one running animation between images of the same URL; the
  // fragment makes this one start from its beginning.
  const [run] = useState(() => ++mounts)

  useEffect(() => {
    if (delayMs === 0) return
    const timer = setTimeout(() => setDue(true), delayMs)
    return () => clearTimeout(timer)
  }, [delayMs])

  return (
    <div className="gst-art" aria-hidden="true">
      {due && (
        <img
          alt=""
          draggable={false}
          src={`data:image/svg+xml,${encodeURIComponent(svg)}#${run}`}
        />
      )}
    </div>
  )
}
