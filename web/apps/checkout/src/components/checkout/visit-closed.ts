// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The `oww/` code makes `useAsyncMutation` show the message as it is. */
export class VisitClosedError extends Error {
  readonly code = "oww/visit-closed"
  constructor() {
    super("Dieser Besuch ist nicht mehr offen.")
  }
}

const codeOf = (err: unknown) => (err as { code?: unknown } | null)?.code

/**
 * A refused write to the person's own checkout: the rules let them change it
 * for as long as it is open, so it was closed or cancelled elsewhere.
 */
export function asVisitClosed(err: unknown): unknown {
  return codeOf(err) === "permission-denied" ? new VisitClosedError() : err
}

/** The close callable's refusal, whose own words are English. */
export function asCloseRefusal(err: unknown): unknown {
  return codeOf(err) === "functions/failed-precondition" &&
    / is not open/.test(err instanceof Error ? err.message : "")
    ? new VisitClosedError()
    : err
}
