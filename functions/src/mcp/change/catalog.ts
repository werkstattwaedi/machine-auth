// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to the inventory: articles, and the price lists they are printed on. */

import { getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { z } from "zod";
import {
  WORKSHOP_IDS,
  WORKSHOP_LABELS,
  composeName,
  freeCodeFor,
  storedVariants,
  type CatalogDataItem,
  type CatalogDataVariant,
  type CatalogVariant,
  type WorkshopId,
} from "@oww/shared";
import {
  PriceListDeriveError,
  derivePriceListRenderData,
  type PriceListSourceItem,
} from "../../price_list/derive_render_data";
import { isPlainMap } from "../query/read";
import { sameValue, type Data, type Draft } from "./draft";
import {
  operation,
  recordInput,
  undescribed,
  type Area,
  type Description,
  type PlanContext,
} from "./operation";
import { counted, listed, refuse, say, type Phrase } from "./phrase";

const catalog = () => getFirestore().collection("catalog");
const priceLists = () => getFirestore().collection("price_lists");

const textList = (value: unknown) => (Array.isArray(value) ? value : []).map(String);
const variantsOf = (data: Data) =>
  (Array.isArray(data.variants) ? data.variants : []) as CatalogVariant[];
const basePrice = (data: Data) => variantsOf(data)[0]?.unitPrice?.default ?? 0;
/** Also true of one without the field, as everywhere else. */
const isActive = (data: Data) => data.active !== false;

// --- Which articles the data of a workshop is about ------------------------

/**
 * Machine time, services, membership and badge are articles as well, but the
 * code refers to them. They are never part of a workshop's list.
 */
async function isSpecial(draft: Draft): Promise<(id: string, data: Data) => boolean> {
  const machines = await draft.all(getFirestore().collection("machine"));
  const references = await draft.get(getFirestore().doc("config/catalog-references"));
  const ids = new Set(
    [
      ...Object.values(references ?? {}),
      ...[...machines.values()].map((machine) => machine.checkoutTemplateId),
    ].flatMap((ref) => {
      const { id } = (ref ?? {}) as Partial<DocumentReference>;
      return typeof id === "string" ? [id] : [];
    })
  );
  return (id, data) => ids.has(id) || (data.type ?? "material") !== "material";
}

const inCategory = (data: Data, category: readonly string[]) => {
  const path = textList(data.category);
  return category.every((part, i) => path[i] === part);
};

/** " Der nächste freie ist 6014.", if there is one. */
function freeCode(
  all: ReadonlyMap<string, Data>,
  {
    workshops: [workshop] = [],
    category: [category] = [],
  }: { workshops?: string[]; category?: string[] }
): string {
  if (!workshop) return "";
  const free = freeCodeFor({ workshop, category }, [...all.values()].map(codeOwner));
  return free ? ` Der nächste freie ist ${free}.` : "";
}

/** Machine time has numbers of its own, so it is in no workshop here. */
export const codeOwner = (data: Data) => ({
  code: String(data.code),
  workshops: (data.type ?? "material") === "material" ? textList(data.workshops) : [],
  category: textList(data.category)[0],
});

// --- Fields ----------------------------------------------------------------

const chf = z.number().min(0).max(100_000);
const code = z
  .string()
  .regex(/^\d{4}$/)
  .describe("4 digits, as on the label");
const category = z.array(z.string().trim().min(1).max(60)).min(1).max(3);
const labelName = z.string().trim().min(1).max(80);
const labelMass = z.string().trim().max(40);
const workshop = z.enum(WORKSHOP_IDS as [WorkshopId, ...WorkshopId[]]);
const variants = z
  .array(
    z.strictObject({
      id: z
        .string()
        .regex(/^[\w-]{1,40}$/)
        .describe("Never changes, e.g. default, a3."),
      label: z
        .string()
        .trim()
        .max(60)
        .optional()
        .describe("Needed for a new variant but the first. Left out, it stays."),
      pricingModel: z
        .enum(["area", "length", "weight", "count", "time", "sla", "direct"])
        .describe("What the price is for: m², m, kg, piece, hour, litre of resin, any amount."),
      unitPrice: z.strictObject({
        default: chf.describe("CHF, at most 2 decimals"),
        member: chf
          .nullable()
          .optional()
          .describe("null: members pay the same. Left out: their price stays as it is."),
      }),
    })
  )
  .min(1)
  .max(20)
  .describe("All ways to buy it; replaces the old ones. The first is the article itself.");

export const articleInput = z
  .union([
    z
      .string()
      .max(300)
      // Letters: the few articles without a number, such as BADGE.
      .transform((text) => (/^[A-Z\d]{1,20}$/.test(text) ? { code: text } : { handle: text })),
    z.strictObject({ new: z.string().max(40) }),
  ])
  .describe('Handle or code of the article, or {"new": label} for one that this change creates.');

export async function loadArticle(ctx: PlanContext, value: unknown) {
  if (!isPlainMap(value) || typeof value.code !== "string") return ctx.load(value, "catalog");
  const found = [...(await ctx.draft.all(catalog()))].find(([, data]) => data.code === value.code);
  if (!found) throw refuse`Einen Artikel mit dem Code ${value.code} gibt es nicht.`;
  return { ref: catalog().doc(found[0]), data: found[1] };
}

/** The ways to buy an article as they are stored. Refuses what zod can't say. */
function checkedVariants(
  of: string,
  given: readonly CatalogDataVariant[],
  current: readonly CatalogVariant[]
): CatalogVariant[] {
  const ids = given.map(({ id }) => id.toLowerCase());
  if (new Set(ids).size < ids.length) throw refuse`${of}: Eine Variante kommt mehrmals vor.`;
  const cents = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
  for (const { unitPrice } of given) {
    if (!cents(unitPrice.default) || !cents(unitPrice.member ?? 0)) {
      throw refuse`${of}: Preise haben höchstens zwei Stellen nach dem Komma.`;
    }
  }
  const stored = storedVariants(given, current);
  if (stored.slice(1).some(({ label }) => !label)) {
    throw refuse`${of}: Jede weitere Variante braucht eine Bezeichnung.`;
  }
  for (const { unitPrice } of stored) {
    if ((unitPrice.member ?? 0) > unitPrice.default) {
      const [member, normal] = [unitPrice.member!, unitPrice.default].map((n) => n.toFixed(2));
      throw refuse`${of}: Mitglieder würden mehr bezahlen (${member} statt ${normal}). Es braucht auch einen neuen Preis für Mitglieder.`;
    }
  }
  return stored;
}

const labelled = (name: unknown, mass: unknown) => ({
  labelName: String(name ?? ""),
  labelMass: String(mass ?? ""),
  name: composeName(String(name ?? ""), String(mass ?? "")),
});

// --- What it leads to ------------------------------------------------------

/** Printed lists that no longer say what the catalog says. */
async function toPrintAgain(draft: Draft, changed: readonly DocumentReference[]) {
  const ids = new Set<string>();
  for (const ref of changed) {
    const [before, after] = [await draft.before(ref), await draft.get(ref)];
    if (before && !sameValue(printed(before), after && printed(after))) ids.add(ref.id);
  }
  const lists: DocumentReference[] = [];
  for (const [id, list] of await draft.all(priceLists())) {
    const ref = priceLists().doc(id);
    const before = await draft.before(ref);
    const items = [...textList(before?.items), ...textList(list.items)];
    if (list.generatedAt && items.some((item) => ids.has(item))) lists.push(ref);
  }
  return lists.length > 0 ? [say`Neu drucken: ${listed(lists, 5)}.`] : [];
}

/** What of an article a price list shows. */
const printed = ({
  labelName: l,
  labelMass: m,
  name,
  category: c,
  variants: v,
  ...rest
}: Data) => ({
  text: [l ?? "", m ?? "", name],
  category: c,
  variants: v,
  active: isActive(rest),
});

/** A slipped decimal point is easy to miss among a hundred new prices. */
async function priceJumps(draft: Draft, refs: readonly DocumentReference[]): Promise<Phrase[]> {
  const [jumped, otherUnit, membersLose, membersPart]: DocumentReference[][] = [[], [], [], []];
  let [higher, lower] = [0, 0];
  for (const ref of refs) {
    const [before, after] = [await draft.before(ref), await draft.get(ref)];
    if (!after) continue;
    const variants = variantsOf(after);
    const [first, ...cuts] = variants.map(({ unitPrice }) => unitPrice.member !== undefined);
    if (cuts.some((has) => has !== first)) membersPart.push(ref);
    if (!before) continue;
    const [was, is] = [basePrice(before), basePrice(after)];
    if (is > was) higher++;
    if (is < was) lower++;
    const pairs = variants.flatMap((now) => {
      const old = variantsOf(before).find(({ id }) => id === now.id);
      return old ? [{ old, now }] : [];
    });
    if (pairs.some(({ old, now }) => old.pricingModel !== now.pricingModel)) otherUnit.push(ref);
    if (
      pairs.some(
        ({ old, now }) => old.unitPrice.member !== undefined && now.unitPrice.member === undefined
      )
    ) {
      membersLose.push(ref);
    }
    const jumps = (from = 0, to = 0) => from > 0 && (to >= 2 * from || to <= from / 2);
    const jumpsBy = ({ old, now }: (typeof pairs)[number]) =>
      old.pricingModel === now.pricingModel &&
      (jumps(old.unitPrice.default, now.unitPrice.default) ||
        (now.unitPrice.member !== undefined && jumps(old.unitPrice.member, now.unitPrice.member)));
    if (pairs.some(jumpsBy)) jumped.push(ref);
  }
  return [
    ...(refs.length > 1 && higher + lower > 0
      ? [say`Preise: ${higher} höher, ${lower} tiefer.`]
      : []),
    ...(jumped.length > 0
      ? [say`Mindestens doppelt oder höchstens halb so teuer wie bisher: ${listed(jumped, 10)}.`]
      : []),
    ...(otherUnit.length > 0
      ? [say`Der Preis gilt neu für eine andere Einheit: ${listed(otherUnit, 10)}.`]
      : []),
    ...(membersLose.length > 0
      ? [say`Mitglieder zahlen neu den normalen Preis: ${listed(membersLose, 10)}.`]
      : []),
    ...(membersPart.length > 0
      ? [
          say`Nur ein Teil der Varianten hat einen Preis für Mitglieder: ${listed(membersPart, 10)}.`,
        ]
      : []),
  ];
}

// --- Operations on articles ------------------------------------------------

const replaceCatalog = operation({
  name: "replace_catalog",
  area: "inventory",
  capability: "catalog.write",
  description:
    "Makes the articles of a workshop, or of one category in it, exactly the given list. Known " +
    "codes are updated, new ones added, and an article that isn't in the list is switched off. So " +
    "give all of them, never only the changed ones; for a few use set_catalog_item. Machine time, " +
    "services, membership and badge are no part of it.",
  label: ({ where }) =>
    `Artikel ${[WORKSHOP_LABELS[where.workshop], ...(where.category ?? [])].join(" › ")}`,
  input: z.strictObject({
    where: z.strictObject({
      workshop,
      category: category.optional().describe("The path from the top, e.g. [Platten]."),
    }),
    movedFrom: z
      .array(workshop)
      .max(WORKSHOP_IDS.length)
      .optional()
      .describe(
        "Workshops whose whole list is in this change, too: their articles may move to this one."
      ),
    items: z
      .array(
        z.strictObject({
          code,
          labelName: labelName.describe("As on the label, e.g. Sperrholz Birke"),
          labelMass: labelMass.optional().describe("As on the label, e.g. 4 mm"),
          category: category.describe("Path from the top, e.g. [Platten, Sperrholz]."),
          variants,
        })
      )
      .min(1)
      .max(1000),
  }),
  async plan(ctx, { where, movedFrom = [], items }) {
    const { draft } = ctx;
    const special = await isSpecial(draft);
    const all = await draft.all(catalog());
    const byCode = new Map([...all].map(([id, data]) => [String(data.code), { id, data }]));
    const inWorkshop = (data: Data) => textList(data.workshops).includes(where.workshop);
    const scope = where.category ?? [];

    const given = new Set<string>();
    const touched: DocumentReference[] = [];
    for (const item of items) {
      if (given.has(item.code)) throw refuse`Der Code ${item.code} kommt mehrmals vor.`;
      given.add(item.code);
      if (item.variants.some((v) => v.unitPrice.default === 0 && v.pricingModel !== "direct")) {
        throw refuse`${item.code}: Der Preis ist 0.`;
      }
      if (!inCategory(item, scope)) {
        throw refuse`${item.code} gehört nicht in die Kategorie ${scope.join(" › ")}.`;
      }
      const existing = byCode.get(item.code);
      const ref = existing ? catalog().doc(existing.id) : await ctx.create(catalog(), item.code);
      let workshops = [where.workshop as string];
      if (existing) {
        const { id, data } = existing;
        if (special(id, data))
          throw refuse`${ref} (${item.code}) ist kein Artikel für diese Liste.`;
        if (inWorkshop(data)) {
          workshops = textList(data.workshops);
          if (!inCategory(data, scope)) {
            throw refuse`${ref} (${item.code}) ist bisher in einer anderen Kategorie.`;
          }
        } else if (isActive(data)) {
          const others = textList(data.workshops);
          const stays = others.filter((w) => !(movedFrom as string[]).includes(w));
          if (others.length > 0 && stays.length === others.length) {
            throw refuse`${item.code} ist schon ${ref} in einer anderen Werkstatt. Zieht er um, muss auch deren Liste dabei sein.`;
          }
          workshops = [where.workshop, ...stays];
        }
      }
      draft.put(ref, article(item, existing?.data ?? null, workshops));
      touched.push(ref);
    }
    for (const [id, data] of all) {
      if (!isActive(data) || given.has(String(data.code)) || special(id, data)) continue;
      if (!inWorkshop(data) || !inCategory(data, scope)) continue;
      const ref = catalog().doc(id);
      const others = textList(data.workshops).filter((w) => w !== where.workshop);
      // One that another workshop sells, too, only leaves this one.
      draft.put(
        ref,
        others.length > 0 ? { ...data, workshops: others } : { ...data, active: false }
      );
      touched.push(ref);
    }

    return async (): Promise<Description> => {
      let [added, changed, off, same] = [0, 0, 0, 0];
      for (const ref of touched) {
        const [before, after] = [await draft.before(ref), await draft.get(ref)];
        if (!before) added += after ? 1 : 0;
        else if (!after || (isActive(before) && !isActive(after))) off++;
        else if (sameValue(before, after)) same++;
        else changed++;
      }
      return {
        effects: [
          say`${added} neu, ${changed} geändert, ${off} ausgeschaltet, ${same} unverändert.`,
          ...(await priceJumps(draft, touched)),
          ...(await toPrintAgain(draft, touched)),
        ],
      };
    };
  },
});

function article(
  {
    code,
    labelName,
    labelMass,
    category,
    variants,
  }: Omit<CatalogDataItem, "labelMass"> & {
    labelMass?: string;
  },
  existing: Data | null,
  workshops: string[]
): Data {
  return {
    ...(existing ?? { code, description: null, userCanAdd: true }),
    workshops,
    ...labelled(labelName, labelMass),
    category,
    variants: checkedVariants(code, variants, existing ? variantsOf(existing) : []),
    active: true,
  };
}

const setCatalogItem = operation({
  name: "set_catalog_item",
  area: "inventory",
  capability: "catalog.write",
  description:
    "Creates an article (without `item`; needs code, labelName, workshops and variants) or changes " +
    "one. Leave out what should stay. Of machine time, services, membership and badge only the " +
    "description and the prices can change.",
  label: ({ item }) => (item ? "Artikel ändern" : "Neuer Artikel"),
  input: z.strictObject({
    item: articleInput.optional(),
    code: code
      .optional()
      .describe("4 digits; only for a new one. Without it you learn a free one."),
    labelName: labelName.optional(),
    labelMass: labelMass.nullable().optional(),
    workshops: z.array(workshop).min(1).max(WORKSHOP_IDS.length).optional(),
    category: category
      .optional()
      .describe("Path from the top. [Sonstiges] for a new one if left out."),
    variants: variants.optional(),
    active: z.boolean().optional(),
    userCanAdd: z.boolean().optional().describe("Whether visitors can pick it themselves."),
    description: z.string().trim().max(500).nullable().optional(),
  }),
  async plan(ctx, { item, code: newCode, ...fields }) {
    const { draft } = ctx;
    const existing = item === undefined ? null : await loadArticle(ctx, item);
    const all = await draft.all(catalog());
    const variants =
      fields.variants &&
      checkedVariants(
        existing ? String(existing.data.code) : "Neu",
        fields.variants,
        existing ? variantsOf(existing.data) : []
      );

    let before: Data;
    if (existing) {
      before = existing.data;
      if (newCode !== undefined && newCode !== before.code) {
        throw refuse`Der Code von ${existing.ref} bleibt ${String(before.code)}: Er steht auf den Etiketten.`;
      }
      if ((await isSpecial(draft))(existing.ref.id, before))
        checkSpecial(existing.ref, before, { ...fields, variants });
    } else {
      if (newCode === undefined) {
        throw refuse`Ein neuer Artikel braucht einen Code.${freeCode(all, fields)}`;
      }
      const taken = [...all].find(([, data]) => data.code === newCode);
      if (taken) {
        throw refuse`Den Code ${newCode} hat schon ${catalog().doc(taken[0])}.${freeCode(all, fields)}`;
      }
      if (!fields.labelName || !fields.workshops || !fields.variants) {
        throw refuse`Ein neuer Artikel braucht auch labelName, workshops und variants.`;
      }
      before = {
        code: newCode,
        category: ["Sonstiges"],
        active: true,
        userCanAdd: true,
        description: null,
      };
    }
    const relabelled = fields.labelName !== undefined || fields.labelMass !== undefined;
    const after: Data = {
      ...before,
      ...(relabelled
        ? labelled(
            // One that never had a label is called what it says in `name`.
            fields.labelName ?? (before.labelName || before.name),
            fields.labelMass === undefined ? before.labelMass : fields.labelMass
          )
        : {}),
      ...(fields.workshops ? { workshops: fields.workshops } : {}),
      ...(fields.category ? { category: fields.category } : {}),
      ...(variants ? { variants } : {}),
      ...(fields.active === undefined ? {} : { active: fields.active }),
      ...(fields.userCanAdd === undefined ? {} : { userCanAdd: fields.userCanAdd }),
      ...(fields.description === undefined ? {} : { description: fields.description || null }),
    };
    const ref = existing?.ref ?? (await ctx.create(catalog()));
    draft.put(ref, after);

    return async () => {
      const [stored, final] = [await draft.before(ref), await draft.get(ref)];
      if (!final) return { effects: [] };
      const fromList = ["labelName", "labelMass", "category", "variants", "active"].some(
        (field) => !sameValue(stored?.[field], final[field])
      );
      const special = (await isSpecial(draft))(ref.id, final);
      return {
        effects: [
          ...(await priceJumps(draft, [ref])),
          ...(await toPrintAgain(draft, [ref])),
          ...(fromList && !special
            ? [
                say`Gehört auch in die Liste der Werkstatt: Beim nächsten Hochladen gilt wieder, was dort steht.`,
              ]
            : []),
        ],
      };
    };
  },
});

/** The code looks these up, and bills them by the ids of their variants. */
function checkSpecial(
  ref: DocumentReference,
  before: Data,
  {
    variants: given,
    description: _,
    ...others
  }: Record<string, unknown> & {
    variants?: CatalogVariant[];
  }
): void {
  // The label is on the bill as well.
  const shape = (all: readonly CatalogVariant[]) =>
    all.map(({ id, label, pricingModel }) => `${id}:${pricingModel}:${label ?? ""}`).join();
  if (
    Object.values(others).some((value) => value !== undefined) ||
    (given && shape(given) !== shape(variantsOf(before)))
  ) {
    throw refuse`Von ${ref} lassen sich nur Beschreibung und Preise ändern: Die Abrechnung hängt daran.`;
  }
}

/** Whether a visit has it on it. */
const isUsed = (draft: Draft, ref: DocumentReference) =>
  draft.finds(getFirestore().collectionGroup("items").where("catalogId", "==", ref));

const removeCatalogItem = operation({
  name: "remove_catalog_item",
  area: "inventory",
  capability: "catalog.write",
  description:
    "Deletes an article that no visit refers to, such as one made by mistake; any other is " +
    "switched off. Takes it off the price lists, too.",
  label: () => "Artikel entfernen",
  input: z.strictObject({ item: articleInput }),
  async plan(ctx, { item }) {
    const { draft } = ctx;
    const { ref, data } = await loadArticle(ctx, item);
    if ((await isSpecial(draft))(ref.id, data)) {
      throw refuse`${ref} kann nicht entfernt werden: Die Abrechnung hängt daran.`;
    }
    const used = await isUsed(draft, ref);
    draft.put(ref, used ? { ...data, active: false } : null);
    const from: DocumentReference[] = [];
    for (const [id, list] of await draft.all(priceLists())) {
      const items = textList(list.items);
      if (!items.includes(ref.id)) continue;
      from.push(priceLists().doc(id));
      draft.put(priceLists().doc(id), {
        ...list,
        items: items.filter((other) => other !== ref.id),
      });
    }
    return async () => ({
      effects: [
        used
          ? say`Wird ausgeschaltet und nicht gelöscht, weil er schon bezogen wurde.`
          : say`Wird gelöscht: Er wurde noch nie bezogen.`,
        ...(from.length > 0 ? [say`Verschwindet von: ${listed(from, 5)}.`] : []),
        ...(await toPrintAgain(draft, [ref])),
      ],
    });
  },
});

// --- Price lists -----------------------------------------------------------

const PRINT_PROBLEMS: Record<PriceListDeriveError["reason"], string> = {
  empty: "Sie hat keine Artikel",
  "mixed-workshops": "Die Artikel sind aus verschiedenen Werkstätten",
  "no-workshop": "Kein Artikel gehört zu einer Werkstatt",
  "unknown-workshop": "Ein Artikel gehört zu einer Werkstatt, die es nicht gibt",
  "too-many-variants": "Eine Kategorie hat zu viele verschiedene Varianten für ein Blatt",
};

/** Why it can't be printed as it is then, or null. */
async function printProblem(
  draft: Draft,
  list: Data
): Promise<PriceListDeriveError["reason"] | null> {
  const items: PriceListSourceItem[] = [];
  for (const id of textList(list.items)) {
    const data = await draft.get(catalog().doc(id));
    // Printing leaves out what is switched off, too.
    if (data && isActive(data)) items.push(data as unknown as PriceListSourceItem);
  }
  try {
    derivePriceListRenderData(items, { qrUrl: "", stand: "" });
    return null;
  } catch (err) {
    if (err instanceof PriceListDeriveError) return err.reason;
    throw err;
  }
}

const setPriceList = operation({
  name: "set_price_list",
  area: "inventory",
  capability: "catalog.write",
  description:
    "Creates a price list to print (without `priceList`; needs name and addItems) or changes one. " +
    "All articles have to be of the same workshop. The sheet itself is printed in the admin app.",
  label: ({ priceList }) => (priceList ? "Preisliste ändern" : "Neue Preisliste"),
  input: z.strictObject({
    priceList: recordInput("the price list to change").optional(),
    name: z.string().trim().min(1).max(80).optional(),
    footer: z.string().trim().max(200).nullable().optional(),
    active: z.boolean().optional(),
    addItems: z.array(articleInput).min(1).max(300).optional(),
    removeItems: z.array(articleInput).min(1).max(300).optional(),
  }),
  async plan(ctx, { priceList, name, footer, active, addItems = [], removeItems = [] }) {
    const { draft } = ctx;
    const existing = priceList === undefined ? null : await ctx.load(priceList, "price_lists");
    const before = existing?.data ?? { items: [], footer: "", active: true };
    if (!existing && (!name || addItems.length === 0)) {
      throw refuse`Eine neue Preisliste braucht einen Namen und Artikel.`;
    }
    const items = new Set(textList(before.items));
    for (const value of removeItems) items.delete((await loadArticle(ctx, value)).ref.id);
    for (const value of addItems) {
      const { ref, data } = await loadArticle(ctx, value);
      if (!isActive(data)) throw refuse`${ref} ist ausgeschaltet.`;
      items.add(ref.id);
    }
    const after: Data = {
      ...before,
      ...(name === undefined ? {} : { name }),
      ...(footer === undefined ? {} : { footer: footer ?? "" }),
      ...(active === undefined ? {} : { active }),
      items: [...items],
    };
    if (addItems.length + removeItems.length > 0) {
      const problem = await printProblem(draft, after);
      if (problem) throw refuse`So lässt sie sich nicht drucken: ${PRINT_PROBLEMS[problem]}.`;
    }
    const ref = existing?.ref ?? (await ctx.create(priceLists()));
    draft.put(ref, after);
    return async () => {
      const [stored, final] = [await draft.before(ref), await draft.get(ref)];
      const changed =
        final && ["items", "footer"].some((field) => !sameValue(stored?.[field], final[field]));
      return {
        effects:
          changed && final.active !== false
            ? [
                stored?.generatedAt
                  ? say`Das Blatt muss neu gedruckt werden.`
                  : say`Drucken geht danach im Admin unter Preislisten.`,
              ]
            : [],
      };
    };
  },
});

const removePriceList = operation({
  name: "remove_price_list",
  area: "inventory",
  capability: "catalog.write",
  description: "Deletes a price list. The articles stay.",
  label: () => "Preisliste löschen",
  input: z.strictObject({ priceList: recordInput("the price list") }),
  async plan({ draft, load }, { priceList }) {
    const { ref, data } = await load(priceList, "price_lists");
    draft.put(ref, null);
    if (!data.generatedAt) return undescribed;
    return async () => ({
      effects: [say`Der QR-Code auf dem gedruckten Blatt führt danach zu keiner Liste mehr.`],
    });
  },
});

export const INVENTORY_OPERATIONS = [
  replaceCatalog,
  setCatalogItem,
  removeCatalogItem,
  setPriceList,
  removePriceList,
];

export const INVENTORY_AREA: Area = {
  description:
    "Articles people can buy, and the printed price lists. Read them with search_catalog, or with " +
    "query_data from catalog and price_lists. The prices are worked out in a spreadsheet outside; " +
    "take finished ones from there and never calculate any yourself. A price counts for what is " +
    "recorded from then on; what is on an open visit keeps its price.",
  async check(draft) {
    const problems: Phrase[] = [];
    const written = draft.writes().filter(({ ref }) => ref.parent.id === "catalog");
    if (written.length > 0) {
      const byCode = new Map<string, DocumentReference>();
      for (const [id, data] of await draft.all(catalog())) {
        const ref = catalog().doc(id);
        const other = byCode.get(String(data.code));
        if (other && written.some((write) => [ref.path, other.path].includes(write.ref.path))) {
          problems.push(say`${other} und ${ref} haben denselben Code ${String(data.code)}.`);
        }
        byCode.set(String(data.code), ref);
      }
    }
    // Also when undoing: somebody may have bought a new article by now.
    for (const { ref, kind } of written) {
      if (kind === "delete" && (await isUsed(draft, ref))) {
        problems.push(say`${ref} wurde inzwischen bezogen und kann nicht gelöscht werden.`);
      }
    }
    return problems;
  },
};
