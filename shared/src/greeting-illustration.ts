// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { fillGreeting } from "./greetings"

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
}

function escapeXml(value: string): string {
  return (
    value
      // Not allowed in XML at all, not even escaped: one would blank the picture.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
      .replace(/[&<>"']/g, (char) => XML_ESCAPES[char])
  )
}

/** Comments, CDATA, processing instructions, tags (quoted ">" allowed), text. */
const MARKUP =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+/g

/**
 * Fill `{name}` and `{n}` in a stored illustration, e.g. the number on the
 * milestone cup. Only the character data inside `<text>` is touched, never an
 * attribute or the `<style>`, so a value can't change the drawing itself.
 */
export function fillGreetingIllustration(
  svg: string,
  values: { name: string; n: number }
): string {
  if (!svg.includes("{n}") && !svg.includes("{name}")) return svg
  const escaped = { name: escapeXml(values.name), n: values.n }
  let depth = 0
  return svg.replace(MARKUP, (part) => {
    if (/^<text[\s>]/.test(part)) {
      if (!part.endsWith("/>")) depth++
      return part
    }
    if (/^<\/text\s*>$/.test(part)) {
      depth = Math.max(0, depth - 1)
      return part
    }
    return depth > 0 && part[0] !== "<" ? fillGreeting(part, escaped) : part
  })
}
