// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * A mistake in what Claude sent. The message goes back to Claude, so it
 * never quotes a value: the value may be a name typed into the chat, and
 * the message may end up in a log.
 */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}
