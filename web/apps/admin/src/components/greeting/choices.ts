// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import {
  GREETING_SITUATION_LABELS,
  GREETING_WEATHER_LABELS,
  WORKSHOP_IDS,
  WORKSHOP_LABELS,
  isWorkshopId,
  type GreetingSituation,
  type GreetingWeather,
} from "@oww/shared"
import type { Choice } from "./choice-select"

function choicesOf<V extends string>(labels: Record<V, string>): Choice<V>[] {
  return (Object.keys(labels) as V[]).map((value) => ({ value, label: labels[value] }))
}

export const SITUATIONS: Choice<GreetingSituation>[] = choicesOf(GREETING_SITUATION_LABELS)
export const WEATHERS: Choice<GreetingWeather>[] = choicesOf(GREETING_WEATHER_LABELS)

/** Without «Diverses»: the kiosk never counts it as someone's workshop. */
export const WORKSHOPS: Choice<string>[] = WORKSHOP_IDS.filter(
  (id) => id !== "diverses",
).map((id) => ({ value: id, label: WORKSHOP_LABELS[id] }))

/** With the stored one, should it be one that isn't offered. */
export function workshopChoices(stored: string): Choice<string>[] {
  if (WORKSHOPS.some(({ value }) => value === stored)) return WORKSHOPS
  const label = isWorkshopId(stored) ? WORKSHOP_LABELS[stored] : stored
  return [...WORKSHOPS, { value: stored, label }]
}

export const WEEKDAYS = [
  "Montag",
  "Dienstag",
  "Mittwoch",
  "Donnerstag",
  "Freitag",
  "Samstag",
  "Sonntag",
].map((label, i) => ({ value: i + 1, label }))

export const MONTHS = [
  "Januar",
  "Februar",
  "März",
  "April",
  "Mai",
  "Juni",
  "Juli",
  "August",
  "September",
  "Oktober",
  "November",
  "Dezember",
].map((label, i) => ({ value: i + 1, label }))

/** `from`, `from` + 1, … `to`. */
export function numbers(
  from: number,
  to: number,
  label: (n: number) => string,
): Choice<number>[] {
  return Array.from({ length: to - from + 1 }, (_, i) => ({
    value: from + i,
    label: label(from + i),
  }))
}
