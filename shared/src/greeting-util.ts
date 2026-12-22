// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Shape checks for stored and submitted greetings; not part of the package API. */

/** Own keys only: a stored key like "constructor" must not hit the prototype. */
export function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
}
