// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * PLACEHOLDER (#872): the real validator is built on a parallel branch and
 * replaces this file. Until then every upload is refused, so nothing
 * unchecked can be stored.
 */
export function validateGreetingSvg(
  _svg: string
): { ok: true } | { ok: false; message: string } {
  return { ok: false, message: "Bilder können noch nicht hochgeladen werden." };
}
