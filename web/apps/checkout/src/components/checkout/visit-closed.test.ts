// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest"
import { asCloseRefusal, VisitClosedError } from "./visit-closed"

const refusal = (code: string, message: string) =>
  Object.assign(new Error(message), { code: `functions/${code}` })

it("shows the close's reason about the persons, but not its English ones", () => {
  const reason =
    "Interne Nutzung ist nicht möglich, solange weitere Personen erfasst sind."
  expect(asCloseRefusal(refusal("invalid-argument", reason))).toMatchObject({
    code: expect.stringMatching(/^oww\//),
    message: reason,
  })
  const english = refusal("invalid-argument", "persons[] must be valid")
  expect(asCloseRefusal(english)).toBe(english)
  expect(
    asCloseRefusal(refusal("failed-precondition", "Checkout c1 is not open")),
  ).toBeInstanceOf(VisitClosedError)
})
