// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The wall's colour in the address (`?wall=f6edd8`): a page that replaces one
 * with its wall up starts with the same wall, so that it seems to stay (#872).
 * index.html paints it before any code is there.
 */

const COLOUR = /[0-9a-f]{6}/i

export function wallParam(tint: string | null | undefined): string {
  return tint?.match(COLOUR)?.[0] ?? ""
}

export function wallTint(param: string | undefined): string | undefined {
  const colour = param?.match(COLOUR)?.[0]
  return colour && `#${colour}`
}
