// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The path if it is a page of this app, else undefined. */
export function safeReturnPath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.startsWith("/")) return undefined
  let url: URL
  try {
    url = new URL(raw, window.location.origin)
  } catch {
    return undefined
  }
  if (url.origin !== window.location.origin) return undefined
  // Checked after parsing, which removes dot segments and control characters
  // that could hide a second slash: `//host` would be another website.
  if (!/^\/[^/]/.test(url.pathname)) return undefined
  if (/^\/(login|link-account)(\/|$)/.test(url.pathname)) return undefined
  return url.pathname
}
