// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Handles (ADR-0055): `<type>_<text>`, an encrypted reference in place of a
 * value that must not reach a chat transcript. Encrypted is where the value
 * is found, never the value itself.
 *
 * AES-SIV, because it is deterministic (the same record gives the same
 * handle within a session, so Claude can count and group by it) and
 * authenticated (a changed or invented handle does not open). The session,
 * its owner and the handle's type are bound in, so a handle cannot be moved
 * to another session or passed off as another type.
 */

import { specOfHandle, specOfPath, COLLECTIONS, type RecordHandleType } from "./fields";

export type HandleType = RecordHandleType | "value";

/** AES-256-SIV takes two 256-bit keys. */
export const HANDLE_KEY_BYTES = 64;

export type HandleTarget =
  | { type: RecordHandleType; path: string }
  /** Any other hidden value: the document and the way to the field in it. */
  | { type: "value"; path: string; field: string[] };

export interface HandleCodec {
  /** Null if the document is in no queryable collection. */
  record(path: string): string | null;
  value(path: string, field: readonly string[]): string;
  /** Null for anything this session did not issue. */
  open(handle: string): HandleTarget | null;
}

const TYPES: readonly HandleType[] = [
  ...Object.values(COLLECTIONS).map((spec) => spec.handle),
  "value",
];
const HANDLE = `(${TYPES.join("|")})_([A-Za-z0-9_-]{20,1000})`;
const WHOLE = new RegExp(`^${HANDLE}$`);

/** Everything in a text that looks like a handle. */
export function findHandles(text: string): { handle: string; index: number }[] {
  return [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_-])${HANDLE}`, "g"))].map((match) => ({
    handle: match[0],
    index: match.index,
  }));
}

/** `bills/x` ⇄ `x`, and `checkouts/x/items/y` ⇄ `x/y`: shorter handles. */
function shorten(path: string): string {
  return path
    .split("/")
    .filter((_, i) => i % 2 === 1)
    .join("/");
}
function lengthen(type: RecordHandleType, ids: string): string {
  if (type !== "visititem") return `${specOfHandle(type).collection}/${ids}`;
  const [visit, item] = ids.split("/");
  return `checkouts/${visit}/items/${item}`;
}

export async function handleCodec(
  key: Uint8Array,
  sessionId: string,
  ownerUid: string
): Promise<HandleCodec> {
  // ESM only, and needed by few of the calls that reach this module.
  const { aessiv } = await import("@noble/ciphers/aes.js");
  const utf8 = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
  const cipher = (type: HandleType) =>
    aessiv(key, utf8("oww-mcp-handle-1"), utf8(sessionId), utf8(ownerUid), utf8(type));

  const seal = (type: HandleType, plain: string) =>
    `${type}_${Buffer.from(cipher(type).encrypt(utf8(plain))).toString("base64url")}`;

  return {
    record(path) {
      const spec = specOfPath(path);
      return spec && seal(spec.handle, shorten(path));
    },
    value: (path, field) => seal("value", JSON.stringify([path, ...field])),
    open(handle) {
      const match = WHOLE.exec(handle);
      if (!match) return null;
      const type = match[1] as HandleType;
      const bytes = Buffer.from(match[2], "base64url");
      // Node reads sloppy base64 too; one handle must have one spelling.
      if (bytes.toString("base64url") !== match[2]) return null;
      let plain: string;
      try {
        plain = Buffer.from(cipher(type).decrypt(new Uint8Array(bytes))).toString("utf8");
      } catch {
        return null;
      }
      if (type !== "value") return { type, path: lengthen(type, plain) };
      const [path, ...field] = JSON.parse(plain) as string[];
      return { type, path, field };
    },
  };
}
