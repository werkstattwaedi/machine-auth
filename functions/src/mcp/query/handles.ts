// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * What stands in a chat for what must not be there in the clear (ADR-0055):
 *
 * - a **handle**, the Firestore path of a record with each id encrypted:
 *   `users/<text>`, `checkouts/<text>/items/<text>`;
 * - a **hidden value**, `hidden_<text>`, the encrypted value itself.
 *
 * AES-SIV, because it is deterministic (the same record or value gives the
 * same text within a session, so Claude can count, group and compare by it)
 * and authenticated (a changed or invented one does not open). The session,
 * its owner and the place in the path are bound in, so nothing can be moved
 * to another session or passed off as something else.
 */

import { collectionOf, COLLECTIONS, type CollectionName } from "./fields";

/** AES-256-SIV takes two 256-bit keys. */
export const HANDLE_KEY_BYTES = 64;

/** A date is its own kind, so that our pages can show it as one. */
export type HiddenValue = string | number | boolean | { date: string };

export type Opened =
  | { type: "record"; collection: CollectionName; path: string }
  | { type: "hidden"; value: HiddenValue };

export interface HandleCodec {
  /** Null if the document is in no queryable collection. */
  record(path: string): string | null;
  hidden(value: HiddenValue): string;
  /** Null for anything this session did not issue. */
  open(text: string): Opened | null;
}

const SEALED = "[A-Za-z0-9_-]{20,}";
const RECORDS = Object.keys(COLLECTIONS)
  // The longer path first, or its start would match alone.
  .sort((a, b) => b.length - a.length)
  .map((name) =>
    name
      .split("/")
      .map((part) => `${part}/${SEALED}`)
      .join("/")
  );
const ANY = `(?:${RECORDS.join("|")}|hidden_${SEALED})`;
const WHOLE = new RegExp(`^${ANY}$`);

/**
 * Not in the middle of a word or path, but right after another one, as in
 * `users/7k2f…/users/9x4c…`. runtime.js in the web app does the same.
 */
const START = "(?<![A-Za-z0-9_-])(?<!(?<![A-Za-z0-9_-]{20})/)";
const IN_TEXT = `${START}(?:${RECORDS.join("|")})|(?<![A-Za-z0-9_-])hidden_${SEALED}`;

/** Everything in a text that looks like a handle or a hidden value. */
export function findSealed(text: string): { sealed: string; index: number }[] {
  return [...text.matchAll(new RegExp(IN_TEXT, "g"))].map((match) => ({
    sealed: match[0],
    index: match.index,
  }));
}

/** Hidden values are padded to this, or their length would tell them apart. */
const BLOCK_BYTES = 32;

function pad(json: string): string {
  const over = Buffer.byteLength(json) % BLOCK_BYTES;
  // JSON ignores spaces at the end.
  return over === 0 ? json : json + " ".repeat(BLOCK_BYTES - over);
}

export async function handleCodec(
  key: Uint8Array,
  sessionId: string,
  ownerUid: string
): Promise<HandleCodec> {
  // ESM only, and needed by few of the calls that reach this module.
  const { aessiv } = await import("@noble/ciphers/aes.js");
  const utf8 = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
  /** `place` is the collection's real path, or "" for a hidden value. */
  const cipher = (place: string) =>
    aessiv(key, utf8("oww-mcp-handle-1"), utf8(sessionId), utf8(ownerUid), utf8(place));

  const seal = (place: string, plain: string) =>
    Buffer.from(cipher(place).encrypt(utf8(plain))).toString("base64url");
  const unseal = (place: string, sealed: string): string | null => {
    const bytes = Buffer.from(sealed, "base64url");
    // Node reads sloppy base64 too; one handle must have one spelling.
    if (bytes.toString("base64url") !== sealed) return null;
    try {
      return Buffer.from(cipher(place).decrypt(new Uint8Array(bytes))).toString("utf8");
    } catch {
      return null;
    }
  };

  return {
    record(path) {
      if (!collectionOf(path)) return null;
      const parts = path.split("/");
      return parts
        .map((part, i) => (i % 2 === 0 ? part : seal(parts.slice(0, i).join("/"), part)))
        .join("/");
    },
    hidden: (value) => `hidden_${seal("", pad(JSON.stringify(value)))}`,
    open(text) {
      if (!WHOLE.test(text)) return null;
      if (text.startsWith("hidden_")) {
        const json = unseal("", text.slice("hidden_".length));
        return json === null ? null : { type: "hidden", value: JSON.parse(json) as HiddenValue };
      }
      const parts = text.split("/");
      for (let i = 1; i < parts.length; i += 2) {
        const id = unseal(parts.slice(0, i).join("/"), parts[i]);
        if (id === null) return null;
        parts[i] = id;
      }
      const path = parts.join("/");
      return { type: "record", collection: collectionOf(path)!, path };
    },
  };
}
