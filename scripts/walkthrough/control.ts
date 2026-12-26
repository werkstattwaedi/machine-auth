// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type Request =
  | { kind: "none" }
  | { kind: "stop" }
  | { kind: "take"; stills: boolean; stamp: number }
  | { kind: "unknown"; word: string; stamp: number };

/**
 * What the files `again` and `stop` in `dir` ask for. `seen` is the stamp of
 * the last request this version has handled: the file stays where it is, so
 * that both versions can read it, also one that is still starting.
 */
export function nextRequest(dir: string, seen: number): Request {
  if (existsSync(join(dir, "stop"))) return { kind: "stop" };
  const again = join(dir, "again");
  if (!existsSync(again)) return { kind: "none" };
  const stamp = statSync(again).mtimeMs;
  const word = readFileSync(again, "utf8").trim();
  // Empty: the shell has created it and not written to it yet.
  if (stamp === seen || !word) return { kind: "none" };
  if (word !== "stills" && word !== "video") return { kind: "unknown", word, stamp };
  return { kind: "take", stills: word === "stills", stamp };
}
