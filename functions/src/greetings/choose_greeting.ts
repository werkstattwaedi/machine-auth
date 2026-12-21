// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * From a person's context to the greeting the kiosk shows (#872, KIO-39 /
 * KIO-41): texts and picture filled in, ready to display. The countdown and
 * the newcomers' line follow the situation in code, never the content, and
 * are not decided here.
 */

import * as logger from "firebase-functions/logger";
import {
  DEFAULT_GREETING_TINT,
  builtInGreeting,
  fillGreeting,
  fillGreetingIllustration,
  pickGreeting,
  weatherKinds,
  type GreetingIllustration,
  type GreetingLayoutId,
  type GreetingSituation,
  type GreetingText,
  type KioskGreeting,
  type WeatherMeasurement,
} from "@oww/shared";
import { NO_GREETING_CONTENT, loadGreetingContent, type GreetingContent } from "./content";
import { waitAtMost } from "./patience";
import { loadGreetingWeather } from "./weather";

/** Rules and pictures after an admin's change normally take a fraction of it. */
const CONTENT_WAIT_MS = 1000;

export interface GreetingPerson {
  userId: string;
  /** `users.firstName` as stored. */
  firstName: string | undefined;
  /** Day number in the workshop, today included. */
  dayNumber: number;
  situation: GreetingSituation | null;
  topWorkshop: string | null;
}

export interface GreetingMaterial {
  content: GreetingContent;
  weather: WeatherMeasurement | null;
}

/** Leads to the built-in texts. */
export const NO_GREETING_MATERIAL: GreetingMaterial = {
  content: NO_GREETING_CONTENT,
  weather: null,
};

/** The part of a `KioskGreeting` that comes from the content. */
export type ChosenGreeting = Omit<KioskGreeting, "howto" | "countdownSeconds">;

/**
 * Everything a greeting needs that doesn't depend on the person. Start it at
 * the beginning of a tap and await it at the end. Never rejects: a badge tap
 * must work without curated content, and quickly. Content that takes too long
 * still ends up in the cache, for the next tap.
 */
export async function loadGreetingMaterial(now: Date = new Date()): Promise<GreetingMaterial> {
  const [content, weather] = await Promise.all([
    waitAtMost(
      loadGreetingContent().catch((error) => {
        logger.warn("greeting content unavailable, using the built-in texts", {
          error: String(error),
        });
        return NO_GREETING_CONTENT;
      }),
      CONTENT_WAIT_MS
    ),
    loadGreetingWeather(now),
  ]);
  return { content: content ?? NO_GREETING_CONTENT, weather };
}

export function chooseGreeting(
  person: GreetingPerson,
  { content, weather }: GreetingMaterial,
  now: Date
): ChosenGreeting {
  const pick = pickGreeting(
    {
      userId: person.userId,
      now,
      dayNumber: person.dayNumber,
      situation: person.situation,
      weather: weatherKinds(weather, content.settings.weather, now),
      topWorkshop: person.topWorkshop,
    },
    content.rules
  );
  if (pick) {
    const { layout, illustration } = pick.rule;
    return fill(
      layout,
      pick.text,
      illustration === null ? undefined : content.illustrations.get(illustration),
      person
    );
  }
  const { layout, text } = builtInGreeting(person.situation);
  return fill(layout, text, undefined, person);
}

function fill(
  layout: GreetingLayoutId,
  text: GreetingText,
  illustration: GreetingIllustration | undefined,
  person: GreetingPerson
): ChosenGreeting {
  // The person writes their own name; a tap must survive whatever is stored.
  const name = typeof person.firstName === "string" ? person.firstName : "";
  const values = { name, n: person.dayNumber };
  return {
    layout,
    title: fillGreeting(text.title, values),
    line: fillGreeting(text.line, values),
    tiles:
      layout === "steps"
        ? (text.tiles ?? []).map((tile) => ({
            heading: fillGreeting(tile.heading, values),
            text: fillGreeting(tile.text, values),
          }))
        : null,
    illustrationSvg: illustration ? fillGreetingIllustration(illustration.svg, values) : null,
    tint: illustration?.tint ?? DEFAULT_GREETING_TINT,
  };
}
