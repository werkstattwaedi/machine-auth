// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { DEFAULT_GREETING_SETTINGS } from "@oww/shared"
import { loadGreetingSeed } from "../../../../scripts/seed-greetings.ts"
import { stillSvg } from "../src/lib/still-svg"
import { clearCollections, getAdminFirestore } from "./helpers"

/**
 * The kiosk greetings an installation starts with, except that the pictures
 * stand still: the kiosk preview plays them, and a screenshot of a moving
 * picture never matches twice.
 */
export async function seedGreetings(): Promise<void> {
  await clearCollections("greeting_rules", "greeting_illustrations")
  const db = getAdminFirestore()
  const seed = loadGreetingSeed()
  const batch = db.batch()
  for (const [id, rule] of seed.rules) batch.set(db.doc(`greeting_rules/${id}`), rule)
  for (const [id, picture] of seed.illustrations) {
    batch.set(db.doc(`greeting_illustrations/${id}`), {
      ...picture,
      svg: stillSvg(picture.svg),
    })
  }
  batch.set(db.doc("config/greetings"), DEFAULT_GREETING_SETTINGS)
  const measuredAt = Date.parse("2026-12-01T22:10:00Z")
  batch.set(db.doc("config/greetingWeather"), {
    measuredAt,
    fetchedAt: measuredAt,
    attemptedAt: measuredAt,
    temperatureC: 3.1,
    maxTodayC: 5.4,
    rain60Mm: 0,
  })
  await batch.commit()
}
