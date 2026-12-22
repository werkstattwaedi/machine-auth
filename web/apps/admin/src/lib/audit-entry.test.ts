// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import { changedFields, entryName } from "./audit-entry"

describe("audit entries", () => {
  it("list the fields whose content changed, whatever the order of keys", () => {
    const before = {
      when: { date: { kind: "day", day: "06-01" } },
      texts: [{ title: "a", line: "b" }],
      weight: 2,
      modifiedBy: "x",
    }
    const after = {
      when: { date: { day: "06-01", kind: "day" } },
      texts: [{ title: "a", line: "c" }],
      active: true,
      modifiedBy: "y",
    }
    expect(changedFields(before, after)).toEqual(["texts", "weight", "active"])
  })

  it("name greetings and pictures, a deleted one too", () => {
    const deleted = { before: { name: "Hobel" }, after: null }
    expect(entryName({ collection: "greeting_illustrations", ...deleted })).toBe("Hobel")
    expect(entryName({ collection: "greeting_rules", before: null, after: {} })).toBeNull()
    expect(entryName({ collection: "users", ...deleted })).toBeNull()
  })
})
