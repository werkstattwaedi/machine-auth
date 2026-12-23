// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Back to the app, with `iss` so it can tell servers apart (RFC 9207). */
export function redirectBack(
  redirectUri: string,
  answer: Record<string, string>,
  state: string | null,
  issuer: string
): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(answer)) url.searchParams.set(name, value);
  if (state !== null) url.searchParams.set("state", state);
  url.searchParams.set("iss", issuer);
  return url.href;
}
