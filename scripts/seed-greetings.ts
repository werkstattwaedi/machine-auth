#!/usr/bin/env npx tsx
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Writes the initial kiosk greetings (#872): the 45 rules of
 * `seed-data/greetings/greetings.json`, the 28 pictures next to it and the
 * defaults in `config/greetings`.
 *
 * From then on the content belongs to the admins («Grüsse» in the admin app),
 * so the script only ever creates: a doc that exists is left alone, whatever
 * it holds. A rule or picture an admin deleted does come back on another run —
 * hence run it once per environment, and only again to add new seeds.
 *
 * Usage:
 *   # Staging / production (ADC; dry-run first)
 *   npx tsx scripts/seed-greetings.ts --env staging --dry-run
 *   npx tsx scripts/seed-greetings.ts --env staging
 *
 *   # Emulator (`npm run seed` includes it)
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx tsx scripts/seed-greetings.ts --env emulator
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Firestore } from "firebase-admin/firestore";
import {
  DEFAULT_GREETING_SETTINGS,
  type GreetingDate,
  type GreetingIllustration,
  type GreetingRule,
  type GreetingWhen,
} from "@oww/shared";

const SEED_DIR = join(dirname(fileURLToPath(import.meta.url)), "seed-data", "greetings");

const PROJECTS: Record<string, string> = {
  prod: process.env.DEPLOY_PROD_PROJECT || "oww-maco",
  staging: process.env.DEPLOY_STAGING_PROJECT || "oww-maco-staging",
  emulator: process.env.FIREBASE_PROJECT_ID || "oww-maco",
};

/** Rule id → name in the admin's list. The ids are document ids: never rename one. */
const RULE_NAMES: Record<string, string> = {
  membership: "Mitgliedschaft",
  "new-badge": "Neues Badge",
  "milestone-5": "5. Besuch",
  "milestone-10": "10. und 25. Besuch",
  "milestone-50": "50. und 75. Besuch",
  "milestone-100": "Ab 100 Besuchen",
  "day-keramik": "Welttag der Keramik",
  "day-holz": "Welttag des Holzes",
  "day-kunst": "Welttag der Kunst",
  "day-idee": "Tag der Kreativität",
  "day-licht": "Tag des Lichts",
  "day-handwerk": "Welttag des Handwerks",
  "day-stricken": "Tag des Strickens",
  "day-stein": "Tag der Geodiversität",
  "day-reparatur": "Reparaturtag",
  "day-freiwillige": "Tag der Freiwilligen",
  "weather-rain": "Regen",
  "weather-heat": "Hitze",
  "weather-snow": "Schnee",
  "weather-frost": "Frost",
  default: "Immer",
  early: "Früh am Morgen",
  morning: "Vormittag",
  noon: "Mittag",
  afternoon: "Nachmittag",
  "evening-1": "Feierabend",
  "evening-2": "Abend",
  late: "Später Abend",
  monday: "Montag",
  friday: "Freitag",
  saturday: "Samstag",
  sunday: "Sonntag",
  spring: "Frühling",
  summer: "Sommer",
  autumn: "Herbst",
  holz: "Holz",
  metall: "Metall",
  keramik: "Keramik",
  textil: "Textil",
  glas: "Glas",
  stein: "Stein",
  schmuck: "Schmuck",
  malen: "Malen & Basteln",
  maker: "Makerspace",
};

/** The catalog counts tiers up (7 = membership), a rule's rank counts down. */
const RANK_OF_TIER: Record<number, number> = { 7: 2, 6: 3, 5: 4, 3: 5, 2: 6, 1: 7 };

interface CatalogWhen {
  event?: "membership" | "newBadge";
  milestone?: number[];
  worldDay?: string;
  weather?: GreetingWhen["weather"];
  hour?: { min?: number; max?: number };
  weekday?: number[];
  date?: [string, string];
  topWorkshop?: string;
}

interface Catalog {
  fixedScreens: { firstBadge: { title: string; line: string; tiles: [string, string][] } };
  greetings: {
    id: string;
    tier: number;
    when: CatalogWhen;
    title: string;
    line: string;
    illustration: string;
    weight?: number;
    active?: boolean;
    /** Set on greetings that wait for another issue. */
    deferred?: string;
  }[];
  worldDays: Record<
    string,
    { date: string } | { nth: number; weekday: number; month: number }
  >;
}

export interface GreetingSeed {
  rules: Map<string, GreetingRule>;
  illustrations: Map<string, GreetingIllustration>;
}

function toWhen(when: CatalogWhen, worldDays: Catalog["worldDays"]): GreetingWhen {
  const { event, milestone, worldDay, hour, date, weather, weekday, topWorkshop, ...rest } = when;
  // A condition dropped here would make its rule match always.
  if (Object.keys(rest).length > 0) {
    throw new Error(`greetings.json: unknown condition ${Object.keys(rest).join(", ")}`);
  }
  const result: GreetingWhen = {};
  if (event) result.situation = event;
  if (milestone) result.dayNumber = milestone;
  // The catalog's last hour is inclusive, a rule's `to` is not.
  if (hour) result.hour = { from: hour.min ?? 0, to: (hour.max ?? 23) + 1 };
  if (weekday) result.weekday = weekday;
  if (weather) result.weather = weather;
  if (topWorkshop) result.topWorkshop = topWorkshop;
  if (date) result.date = { kind: "range", from: date[0], to: date[1] };
  if (worldDay) {
    const day = worldDays[worldDay];
    if (!day) throw new Error(`greetings.json: unknown world day "${worldDay}"`);
    const found: GreetingDate =
      "date" in day
        ? { kind: "day", day: day.date }
        : { kind: "nthWeekday", nth: day.nth, weekday: day.weekday, month: day.month };
    result.date = found;
  }
  return result;
}

function toRules(catalog: Catalog): Map<string, GreetingRule> {
  const { title, line, tiles } = catalog.fixedScreens.firstBadge;
  const rules = new Map<string, GreetingRule>([
    [
      "first-badge",
      {
        name: "Erstes Badge",
        when: { situation: "firstBadge" },
        rank: 1,
        layout: "steps",
        illustration: "first-badge",
        texts: [{ title, line, tiles: tiles.map(([heading, text]) => ({ heading, text })) }],
        active: true,
      },
    ],
  ]);
  // Greetings with the same conditions are the texts of one rule.
  const byWhen = new Map<string, GreetingRule>();
  for (const greeting of catalog.greetings) {
    if (greeting.deferred) continue;
    const key = JSON.stringify(greeting.when);
    const text = { title: greeting.title, line: greeting.line };
    const known = byWhen.get(key);
    if (known) {
      if (known.illustration !== greeting.illustration || (known.weight ?? 1) !== (greeting.weight ?? 1)) {
        throw new Error(`greetings.json: "${greeting.id}" differs from the rest of its rule`);
      }
      known.texts.push(text);
      continue;
    }
    const id = greeting.id in RULE_NAMES ? greeting.id : greeting.id.replace(/-\d+$/, "");
    const rank = RANK_OF_TIER[greeting.tier];
    if (!RULE_NAMES[id] || !rank || rules.has(id)) {
      throw new Error(`greetings.json: no name, no rank or a second rule for "${id}"`);
    }
    const rule: GreetingRule = {
      name: RULE_NAMES[id],
      when: toWhen(greeting.when, catalog.worldDays),
      rank,
      ...(greeting.weight ? { weight: greeting.weight } : {}),
      // The personal occasions get the pennant.
      layout: greeting.tier >= 5 ? "wimpel" : "standard",
      illustration: greeting.illustration,
      texts: [text],
      active: greeting.active ?? true,
    };
    rules.set(id, rule);
    byWhen.set(key, rule);
  }
  return rules;
}

export function loadGreetingSeed(): GreetingSeed {
  const read = (file: string) => readFileSync(join(SEED_DIR, file), "utf8");
  const index = JSON.parse(read("illustrations/index.json")) as {
    id: string;
    name: string;
    tint: string;
  }[];
  return {
    rules: toRules(JSON.parse(read("greetings.json")) as Catalog),
    illustrations: new Map(
      index.map(({ id, name, tint }) => [id, { name, tint, svg: read(`illustrations/${id}.svg`) }])
    ),
  };
}

export interface GreetingSeedResult {
  /** Paths of the docs that were missing (and, without a dry run, created). */
  created: string[];
  existing: number;
}

export async function seedGreetings(
  db: Firestore,
  { dryRun = false }: { dryRun?: boolean } = {}
): Promise<GreetingSeedResult> {
  const { FieldValue } = await import("firebase-admin/firestore");
  const seed = loadGreetingSeed();
  const docs = new Map<string, object>([
    ...[...seed.illustrations].map(([id, d]) => [`greeting_illustrations/${id}`, d] as const),
    ...[...seed.rules].map(([id, d]) => [`greeting_rules/${id}`, d] as const),
    ["config/greetings", DEFAULT_GREETING_SETTINGS],
  ]);

  const snapshots = await db.getAll(...[...docs.keys()].map((path) => db.doc(path)));
  const created = snapshots.filter((s) => !s.exists).map((s) => s.ref.path);
  if (created.length > 0 && !dryRun) {
    // One batch, so the kiosk never reads a rule without its picture, and
    // `create`, so a doc an admin saved in the meantime fails the run instead
    // of being overwritten.
    const batch = db.batch();
    for (const path of created) {
      const audited = path.startsWith("greeting_")
        ? { modifiedBy: null, modifiedAt: FieldValue.serverTimestamp() }
        : {};
      batch.create(db.doc(path), { ...docs.get(path), ...audited });
    }
    // The kiosk server reloads its cached greetings when this number changes.
    batch.set(
      db.doc("config/greetingsVersion"),
      { version: FieldValue.increment(1) },
      { merge: true }
    );
    await batch.commit();
  }
  return { created, existing: snapshots.length - created.length };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      env: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const env = values.env ?? "";
  const projectId = Object.hasOwn(PROJECTS, env) ? PROJECTS[env] : undefined;
  if (!projectId) throw new Error("--env must be staging, prod or emulator");
  // With the variable set, "--env prod" would quietly seed an emulator.
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  if ((env === "emulator") !== Boolean(emulatorHost)) {
    throw new Error(
      emulatorHost
        ? "FIRESTORE_EMULATOR_HOST is set: unset it, or use --env emulator"
        : "--env emulator needs FIRESTORE_EMULATOR_HOST"
    );
  }
  const dryRun = values["dry-run"];
  console.log(`Project: ${projectId}, Target: ${emulatorHost ?? "REAL PROJECT"}, Dry-run: ${dryRun}`);

  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore } = await import("firebase-admin/firestore");
  const { created, existing } = await seedGreetings(getFirestore(initializeApp({ projectId })), { dryRun });

  for (const path of created) console.log(`  ${dryRun ? "would create" : "created"} ${path}`);
  console.log(`${dryRun ? "To create" : "Created"}: ${created.length}, already there: ${existing}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(0),
    (e) => {
      console.error((e as Error).message);
      process.exit(1);
    }
  );
}
