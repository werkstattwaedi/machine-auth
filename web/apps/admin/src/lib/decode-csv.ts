// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Excel saves a CSV as UTF-8 only if asked to, and otherwise in Windows' own encoding. */
export function decodeCsv(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder("windows-1252").decode(bytes)
  }
}
