// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Where to go after signing in. The page travels as `?redirect=` as far as
 * /login; from there a magic link opens in a new tab without it and the
 * Google linking page is a detour, so it is also kept in localStorage for as
 * long as a sign-in takes. A link opened on another device lands on the
 * start page: nothing there knows the page.
 */

const KEY = "oww.admin.returnPath"
const MAX_AGE_MS = 15 * 60_000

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

export function rememberReturnPath(path: string): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ path, at: Date.now() }))
  } catch {
    // Storage blocked: the sign-in still works, it just ends on the start page.
  }
}

export function recallReturnPath(): string | undefined {
  try {
    const stored = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as {
      path?: unknown
      at?: unknown
    } | null
    if (typeof stored?.at !== "number") return undefined
    if (Math.abs(Date.now() - stored.at) > MAX_AGE_MS) return undefined
    return safeReturnPath(stored.path)
  } catch {
    return undefined
  }
}

export function forgetReturnPath(): void {
  try {
    window.localStorage.removeItem(KEY)
  } catch {
    // Nothing stored either, then.
  }
}
