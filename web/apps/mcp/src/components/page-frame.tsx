// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Shows a page by Claude where it can't reach anything (ADR-0055). Two
 * frames, see public/frame.html: the outer one is ours and holds the policy,
 * the inner one runs Claude's HTML.
 */

import { useEffect, useMemo, useRef } from "react"
import type { McpPage } from "@oww/shared"
import { frameDocument, selectionFrom } from "@/frame/document"

export function PageFrame({
  page,
  labels,
  onSelect,
}: {
  page: McpPage
  labels: ReadonlyMap<string, string>
  /** Null for a selection that can't be passed on; the one before is over, too. */
  onSelect: (handles: string[] | null) => void
}) {
  const ref = useRef<HTMLIFrameElement>(null)
  const html = useMemo(() => frameDocument(page, labels), [page, labels])

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      // The origin of a sandboxed frame is "null", as is anybody's; the
      // window tells whether it is Claude's page.
      const inner = ref.current?.contentWindow?.[0]
      if (!inner || event.source !== inner) return
      if (event.data?.type === "oww:select") onSelect(selectionFrom(event.data, labels))
    }
    window.addEventListener("message", receive)
    return () => window.removeEventListener("message", receive)
  }, [labels, onSelect])

  return (
    <iframe
      ref={ref}
      src="/frame.html"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      title="Von Claude erstellte Seite"
      className="h-[max(26rem,calc(100dvh-17rem))] w-full rounded-md border bg-white"
      // "*" because the frame has no origin to name. It is our own file: the
      // app's policy lets it be nothing else.
      onLoad={(event) => event.currentTarget.contentWindow?.postMessage(html, "*")}
    />
  )
}
