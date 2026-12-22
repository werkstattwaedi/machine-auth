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

/** Says itself what is in the way. */
class CloseRefusedError extends Error {
  readonly code = "oww/close-refused"
}

/** The close callable's refusal: "not open" is English, and its reasons about
 * the persons come with a code whose messages are mostly English too. */
export function asCloseRefusal(err: unknown): unknown {
  const message = err instanceof Error ? err.message : ""
  if (codeOf(err) === "functions/failed-precondition" && / is not open/.test(message)) {
    return new VisitClosedError()
  }
  if (codeOf(err) === "functions/invalid-argument" && /ist nicht möglich, solange weitere Personen /.test(message)) {
    return new CloseRefusedError(message)
  }
  return err
}
