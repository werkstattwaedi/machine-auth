// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to the kiosk greetings (#872): greetings, pictures, settings. */

import { getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { z } from "zod";
import {
  DEFAULT_GREETING_TINT,
  GREETING_CONDITION_LABELS,
  GREETING_LAYOUTS,
  GREETING_LIMITS,
  GREETING_RANKS,
  GREETING_WEATHER_LABELS,
  MAX_GREETING_RANK,
  MAX_GREETING_WEIGHT,
  WORKSHOP_LABELS,
  describeGreetingWhen,
  greetingSettingsOrDefault,
  greetingsCanMeet,
  isKnownGreetingRule,
  validateGreetingIllustrationMeta,
  validateGreetingRule,
  validateGreetingSettings,
  type GreetingIllustration,
  type GreetingLayoutId,
  type GreetingRule,
  type GreetingValidation,
} from "@oww/shared";
import {
  GREETING_ILLUSTRATIONS,
  GREETING_RULES,
  greetingSettingsDoc,
  prepareGreetingsVersionBump,
} from "../../greetings/content";
import { MAX_ILLUSTRATIONS, MAX_RULES } from "../../greetings/limits";
import { cleanGreetingSvg } from "../../greetings/svg_clean";
import { sameValue, type Data, type Draft } from "./draft";
import { operation, recordInput, undescribed, type Area, type PlanContext } from "./operation";
import { listed, refuse, say, type Phrase } from "./phrase";

const rules = () => getFirestore().collection(GREETING_RULES);
const pictures = () => getFirestore().collection(GREETING_ILLUSTRATIONS);

const monthDay = z.string().describe("MM-DD");
const when = z
  .strictObject({
    situation: z
      .enum(["firstBadge", "newBadge", "membership"])
      .optional()
      .describe(
        "firstBadge: never been here; only greetings with this condition show then. membership: " +
          "just became active."
      ),
    dayNumber: z.array(z.int()).optional().describe("Which day in the workshop it is, e.g. [10]."),
    date: z
      .union([
        z.strictObject({ kind: z.literal("day"), day: monthDay }),
        z.strictObject({ kind: z.literal("range"), from: monthDay, to: monthDay }),
        z.strictObject({
          kind: z.literal("nthWeekday"),
          nth: z.int().min(1).max(5).describe("2 = the second one in the month"),
          weekday: z.int().min(1).max(7).describe("1 = Monday"),
          month: z.int().min(1).max(12),
        }),
      ])
      .optional()
      .describe(
        "Every year again. A range includes both days and may go over the end of the year."
      ),
    weekday: z.array(z.int()).optional().describe("1 = Monday … 7 = Sunday"),
    hour: z
      .strictObject({ from: z.int(), to: z.int() })
      .optional()
      .describe("Full hours, `to` not included: 9 to 12 ends at 11:59."),
    weather: z.enum(Object.keys(GREETING_WEATHER_LABELS) as [string, ...string[]]).optional(),
    topWorkshop: z
      .enum(Object.keys(WORKSHOP_LABELS) as [string, ...string[]])
      .optional()
      .describe("Where the person mostly works."),
  })
  .describe(
    "Conditions; all given must hold, {} = always. Give them all: it replaces the old ones."
  );

const texts = z
  .array(
    z.strictObject({
      title: z.string(),
      line: z.string().describe('May be "".'),
      tiles: z
        .array(z.strictObject({ heading: z.string(), text: z.string() }))
        .optional()
        .describe("Exactly 3, and only with layout steps."),
    })
  )
  .describe(
    "All texts of the greeting; the list replaces the old one. A person sees one of them, " +
      "another one on the next day."
  );

function valid<T>(validation: GreetingValidation<T>): T {
  if (validation.ok) return validation.value;
  throw refuse`${[...new Set(validation.problems.map((p) => p.message))].join(". ")}.`;
}

/** The stored fields only, as the validation wants them. */
function content(data: Data): Data {
  const { modifiedBy: _by, modifiedAt: _at, ...rest } = data;
  return rest;
}

function refsWhere(
  records: ReadonlyMap<string, Data>,
  matches: (data: Data) => boolean
): DocumentReference[] {
  return [...records]
    .filter(([, data]) => matches(data))
    .sort(([, a], [, b]) => String(a.name).localeCompare(String(b.name), "de"))
    .map(([id]) => rules().doc(id));
}

/** Which other greetings a badge could also get when this one matches. */
function neighbours(id: string, rule: GreetingRule, all: ReadonlyMap<string, Data>): Phrase[] {
  const others = new Map([...all].filter(([other]) => other !== id));
  const meeting = (matches: (rank: number) => boolean) =>
    refsWhere(
      others,
      (other) =>
        isKnownGreetingRule(other) &&
        other.active &&
        matches(other.rank) &&
        greetingsCanMeet(rule.when, other.when)
    );
  const above = meeting((rank) => rank < rule.rank);
  const beside = meeting((rank) => rank === rule.rank);
  const below = meeting((rank) => rank > rule.rank);
  return [
    ...(above.length > 0 ? [say`Vorrang haben, wenn sie passen: ${listed(above)}.`] : []),
    ...(beside.length > 0 ? [say`Wechselt sich ab mit: ${listed(beside)}.`] : []),
    ...(below.length > 0 ? [say`Verdrängt, solange er passt: ${listed(below)}.`] : []),
  ];
}

async function pictureOf(draft: Draft, rule: GreetingRule): Promise<GreetingIllustration | null> {
  if (rule.illustration === null) return null;
  return (await draft.get(pictures().doc(rule.illustration))) as GreetingIllustration | null;
}

const setGreeting = operation({
  name: "set_greeting",
  area: "greetings",
  capability: "greetings.write",
  description:
    "Creates a greeting (without `greeting`; needs name and texts) or changes one. Leave out what " +
    `should stay. Titles: without {name} and {n} at most ${GREETING_LAYOUTS.standard.titleMax} ` +
    `characters, ${GREETING_LAYOUTS.steps.titleMax} with layout steps. line: ` +
    `${GREETING_LIMITS.line}. Tiles: heading ${GREETING_LIMITS.tileHeading}, text ` +
    `${GREETING_LIMITS.tileText}. {name} is the first name, {n} the day number; each at most once ` +
    "per text.",
  label: ({ greeting }) => (greeting ? "Gruss ändern" : "Neuer Gruss"),
  input: z.strictObject({
    greeting: recordInput("the greeting to change").optional(),
    name: z.string().optional().describe("For the list in the admin app; not shown at the kiosk."),
    active: z.boolean().optional().describe("true for a new one if left out."),
    rank: z
      .int()
      .optional()
      .describe(
        `1–${MAX_GREETING_RANK}; the lowest matching one wins. ` +
          Object.entries(GREETING_RANKS)
            .map(([rank, label]) => `${rank} ${label}`)
            .join(", ") +
          ". 7 for a new one if left out."
      ),
    weight: z
      .int()
      .optional()
      .describe(`1–${MAX_GREETING_WEIGHT}: how often, compared with others of the same rank.`),
    layout: z
      .enum(Object.keys(GREETING_LAYOUTS) as [GreetingLayoutId, ...GreetingLayoutId[]])
      .optional()
      .describe("wimpel: with a string of pennants, to celebrate. steps: explains with 3 tiles."),
    when: when.optional(),
    illustration: recordInput("a greeting_illustrations record").nullable().optional(),
    texts: texts.optional(),
  }),
  async plan(ctx, { greeting, illustration, ...fields }) {
    const existing = greeting === undefined ? null : await ctx.load(greeting, "greeting_rules");
    const all = await ctx.draft.all(rules());
    if (!existing && all.size >= MAX_RULES) {
      throw refuse`Mehr als ${MAX_RULES} Grüsse gehen nicht.`;
    }
    const before = existing
      ? content(existing.data)
      : { when: {}, rank: MAX_GREETING_RANK, layout: "standard", illustration: null, active: true };
    const rule = valid(
      validateGreetingRule({
        ...before,
        ...fields,
        ...(illustration === undefined
          ? {}
          : {
              illustration:
                illustration && (await ctx.load(illustration, "greeting_illustrations")).ref.id,
            }),
      })
    );
    const ref = existing?.ref ?? (await ctx.create(rules()));
    ctx.draft.put(ref, { ...rule });

    return async () => {
      // The whole change, not this operation: a later one may be about it, too.
      const [stored, final] = [await ctx.draft.before(ref), await ctx.draft.get(ref)];
      if (!final) return { effects: [] };
      const rule = content(final) as unknown as GreetingRule;
      const shows = describeGreetingWhen(rule.when);
      const changed = stored && !sameValue(stored.when, rule.when);
      const shown = await pictureOf(ctx.draft, rule);
      return {
        effects: [
          changed
            ? say`Erscheint: ${shows} (bisher: ${describeGreetingWhen(stored.when)}).`
            : say`Erscheint: ${shows}.`,
          ...(rule.active
            ? neighbours(ref.id, rule, await ctx.draft.all(rules()))
            : [say`Ist ausgeschaltet und erscheint nicht am Kiosk.`]),
        ],
        preview: {
          kind: "greeting",
          layout: rule.layout,
          texts: rule.texts,
          dayNumber: rule.when.dayNumber?.[0] ?? 12,
          svg: shown?.svg ?? null,
          tint: shown?.tint ?? DEFAULT_GREETING_TINT,
        },
      };
    };
  },
});

const removeGreeting = operation({
  name: "remove_greeting",
  area: "greetings",
  capability: "greetings.write",
  description: "Deletes a greeting. To pause one, use set_greeting with active false.",
  label: () => "Gruss löschen",
  input: z.strictObject({ greeting: recordInput("the greeting") }),
  async plan(ctx, { greeting }) {
    const { ref, data } = await ctx.load(greeting, "greeting_rules");
    ctx.draft.put(ref, null);
    const picture = typeof data.illustration === "string" ? data.illustration : null;
    return async () => {
      if (!picture) return { effects: [] };
      const drawing = pictures().doc(picture);
      const unused = (await ctx.draft.get(drawing)) && (await usersOf(ctx, picture)).length === 0;
      return { effects: unused ? [say`Das Bild ${drawing} braucht danach kein Gruss mehr.`] : [] };
    };
  },
});

/** Inactive greetings count too: switching one on must not lose its picture. */
async function usersOf({ draft }: Pick<PlanContext, "draft">, picture: string) {
  return refsWhere(await draft.all(rules()), (rule) => rule.illustration === picture);
}

const setPicture = operation({
  name: "set_greeting_picture",
  area: "greetings",
  capability: "greetings.write",
  description:
    "Adds a picture (without `picture`; needs name and svg) or changes one. It stands to the right " +
    'of the text on a wall in the colour `tint`. The SVG needs xmlns="http://www.w3.org/2000/svg" and viewBox="0 0 320 240", without ' +
    "scripts or anything from outside; text {n} becomes the day number.",
  label: ({ picture }) => (picture ? "Bild ändern" : "Neues Bild"),
  input: z.strictObject({
    picture: recordInput("the picture to change").optional(),
    name: z.string().optional(),
    tint: z.string().optional().describe(`#rrggbb; ${DEFAULT_GREETING_TINT} if left out.`),
    svg: z
      .string()
      .max(500_000)
      .optional()
      .describe("What is left after cleaning may have 100 KB; editors leave a lot behind."),
  }),
  async plan(ctx, { picture, name, tint, svg }) {
    const existing =
      picture === undefined ? null : await ctx.load(picture, "greeting_illustrations");
    const before = existing?.data ?? { tint: DEFAULT_GREETING_TINT };
    const meta = valid(
      validateGreetingIllustrationMeta({ name: name ?? before.name, tint: tint ?? before.tint })
    );
    let drawing = before.svg;
    if (svg !== undefined) {
      const cleaned = cleanGreetingSvg(svg);
      if (!cleaned.ok) throw refuse`${cleaned.message}`;
      drawing = cleaned.svg;
    }
    if (typeof drawing !== "string") throw refuse`Ein neues Bild braucht eine Zeichnung (svg).`;
    if (!existing) {
      if ((await ctx.draft.count(pictures())) >= MAX_ILLUSTRATIONS) {
        throw refuse`Mehr als ${MAX_ILLUSTRATIONS} Bilder gehen nicht.`;
      }
    }
    const ref = existing?.ref ?? (await ctx.create(pictures()));
    ctx.draft.put(ref, { ...before, ...meta, svg: drawing });
    const svgAfter = drawing;
    return async () => {
      const users = existing ? await usersOf(ctx, ref.id) : [];
      return {
        effects: users.length > 0 ? [say`Ändert sich bei: ${listed(users)}.`] : [],
        preview: { kind: "picture", svg: svgAfter, tint: meta.tint ?? DEFAULT_GREETING_TINT },
      };
    };
  },
});

const removePicture = operation({
  name: "remove_greeting_picture",
  area: "greetings",
  capability: "greetings.write",
  description:
    "Deletes a picture. Refused while a greeting uses it, also a switched-off one; an earlier " +
    "operation of the same change may give that greeting another picture.",
  label: () => "Bild löschen",
  input: z.strictObject({ picture: recordInput("the picture") }),
  async plan(ctx, { picture }) {
    const { ref } = await ctx.load(picture, "greeting_illustrations");
    const users = await usersOf(ctx, ref.id);
    if (users.length > 0) throw refuse`Das Bild wird noch verwendet: ${listed(users)}.`;
    ctx.draft.put(ref, null);
    return undescribed;
  },
});

const setSettings = operation({
  name: "set_greeting_settings",
  area: "greetings",
  capability: "greetings.write",
  description:
    "The line that explains the kiosk to newcomers, and from when weather counts as such. " +
    `howto has at most ${GREETING_LIMITS.howto} characters.`,
  label: () => "Einstellungen der Grüsse",
  input: z.strictObject({
    howto: z.string().optional(),
    weather: z
      .strictObject({
        rainMm: z.number().optional().describe("Rain from this many mm in the last hour."),
        snowMaxC: z.number().optional().describe("Precipitation up to this °C is snow."),
        heatC: z.number().optional().describe("Heat from this °C."),
        frostC: z.number().optional().describe("Frost up to this °C."),
      })
      .optional(),
  }),
  async plan(ctx, { howto, weather }) {
    const ref = greetingSettingsDoc();
    const stored = await ctx.draft.get(ref);
    const before = greetingSettingsOrDefault(stored);
    const settings = valid(
      validateGreetingSettings({
        howto: howto ?? before.howto,
        weather: { ...before.weather, ...weather },
      })
    );
    ctx.draft.put(ref, { ...stored, ...settings });
    return undescribed;
  },
});

export const GREETING_OPERATIONS = [
  setGreeting,
  removeGreeting,
  setPicture,
  removePicture,
  setSettings,
];

export const GREETINGS_AREA: Area = {
  description:
    "What a person sees on the kiosk after holding their badge to it. Read the greetings with " +
    "query_data from greeting_rules and the pictures from greeting_illustrations. Titles are in " +
    "Swiss German, the rest in German without ß. A change shows from the next badge on. " +
    `Conditions: ${Object.keys(GREETING_CONDITION_LABELS).join(", ")}; there is no year, so a ` +
    "greeting for one occasion has to be switched off again.",
  current: async () => ({
    settings: greetingSettingsOrDefault((await greetingSettingsDoc().get()).data()),
  }),
  begin: prepareGreetingsVersionBump,
  async check(draft) {
    const problems: Phrase[] = [];
    for (const { ref } of draft.writes()) {
      const data = await draft.get(ref);
      if (ref.parent.id === GREETING_RULES && typeof data?.illustration === "string") {
        if (!(await draft.get(pictures().doc(data.illustration)))) {
          problems.push(say`Das Bild von ${ref} gibt es nicht mehr.`);
        }
      }
      if (ref.parent.id === GREETING_ILLUSTRATIONS && !data) {
        const users = await usersOf({ draft }, ref.id);
        if (users.length > 0)
          problems.push(say`Das Bild ${ref} wird noch verwendet: ${listed(users)}.`);
      }
    }
    return problems;
  },
};
