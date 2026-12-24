// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Sentences about a change (ADR-0057). A record in them is a reference, not a
 * name: Claude gets its handle, and only our own page the name.
 */

import { DocumentReference } from "firebase-admin/firestore";

export type Phrase = (string | DocumentReference)[];

type Part = string | number | DocumentReference | Phrase;

/** say`Das Bild ${ref} wird verwendet.` */
export function say(strings: TemplateStringsArray, ...parts: Part[]): Phrase {
  const phrase: Phrase = [];
  const add = (part: string | DocumentReference) => {
    const last = phrase.length - 1;
    if (typeof part === "string" && typeof phrase[last] === "string") phrase[last] += part;
    else if (part !== "") phrase.push(part);
  };
  strings.forEach((text, i) => {
    add(text);
    if (i >= parts.length) return;
    const part = parts[i];
    if (Array.isArray(part)) part.forEach(add);
    else add(typeof part === "number" ? String(part) : part);
  });
  return phrase;
}

/** "1 Person", "3 Personen" */
export const counted = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;

/** "A, B und 4 weitere" */
export function listed(refs: readonly DocumentReference[], max = 3): Phrase {
  // One left out would take as much room as its name.
  const shown = refs.length === max + 1 ? refs : refs.slice(0, max);
  const more = refs.length - shown.length;
  const phrase = shown.reduce<Phrase>((all, ref, i) => {
    const isLast = i === shown.length - 1 && more === 0;
    return i === 0 ? [ref] : say`${all}${isLast ? " und " : ", "}${ref}`;
  }, []);
  return more > 0 ? say`${phrase} und ${more} weitere` : phrase;
}

/** The operation can't be done as asked. Shown to Claude and on the page. */
export class PlanRefusal extends Error {
  constructor(readonly phrase: Phrase) {
    super("A planned operation was refused");
    this.name = "PlanRefusal";
  }
}

export const refuse = (strings: TemplateStringsArray, ...parts: Part[]): PlanRefusal =>
  new PlanRefusal(say(strings, ...parts));
