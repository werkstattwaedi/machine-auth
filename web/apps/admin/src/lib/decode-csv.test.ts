// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest"
import { decodeCsv } from "./decode-csv"

it("reads what Excel saves, with and without UTF-8", () => {
  expect(decodeCsv(new TextEncoder().encode("Säge m²").buffer as ArrayBuffer)).toBe("Säge m²")
  expect(decodeCsv(new Uint8Array([0x53, 0xe4, 0x67, 0x65, 0x20, 0x6d, 0xb2]).buffer)).toBe("Säge m²")
})
