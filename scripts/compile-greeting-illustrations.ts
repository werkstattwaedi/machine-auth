#!/usr/bin/env npx tsx
// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Compiles the greeting pictures (#872) from the motif code in
 * `seed-data/greetings/motive.html` into one self-contained SVG each, plus
 * `index.json` with their names and wall tints. The output is committed: it
 * is what `seed-greetings.ts` writes, and a diff of it shows what changed.
 *
 * An <img> loads nothing and sees no page, so each file carries its own
 * colours and the part of the CSS it uses. Web fonts can't load there either, so
 * lettering is turned into outlines of the app's typeface. Only a text with a
 * placeholder stays text, in the closest system font.
 *
 *   npx tsx scripts/compile-greeting-illustrations.ts
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";
import * as fontkit from "fontkit";
import { validateGreetingSvg } from "../functions/src/greetings/svg_validate.ts";

const SEED_DIR = join(dirname(fileURLToPath(import.meta.url)), "seed-data", "greetings");
export const ILLUSTRATIONS_DIR = join(SEED_DIR, "illustrations");

const BITTER = fontkit.openSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "../functions/assets/price_list/fonts/Bitter-ExtraBold.ttf"
  )
);

/**
 * For the number the server fills in. The kiosk runs Windows, which has no slab
 * serif of its own; Cambria's digits all stand on the baseline, Georgia's don't.
 */
const PLACEHOLDER_FONTS = "Bitter, Rockwell, Cambria, 'DejaVu Serif', serif";

/** Document id → name on the admin's «Bilder» page. */
const PICTURES: Record<string, string> = {
  default: "Werkzeugwand",
  holz: "Hobel",
  metall: "Hammer und Amboss",
  keramik: "Töpferscheibe",
  textil: "Nähmaschine",
  "glas-perle": "Glasperle am Brenner",
  "stein-schleifen": "Schleifrad",
  schmuck: "Ring",
  malen: "Pinsel und Leinwand",
  makerspace: "3D-Drucker",
  "first-badge": "Badge",
  membership: "Mitgliedschaft",
  milestone: "Pokal",
  kurs: "Kurs",
  "tag-keramik": "Glasierte Schale",
  "tag-holz": "Baumscheibe",
  "tag-kunst": "Farbpalette",
  "tag-idee": "Glühbirne",
  "tag-licht": "Prisma",
  "tag-handwerk": "Werkzeug im Topf",
  "tag-stricken": "Wollknäuel",
  "tag-stein": "Geode",
  "tag-reparatur": "Geflickte Tasse",
  "tag-freiwillige": "Hände mit Herz",
  regen: "Regen",
  hitze: "Glacé",
  schnee: "Schneemann",
  frost: "Eiszapfen",
};

export interface CompiledIllustration {
  id: string;
  name: string;
  tint: string;
  svg: string;
}

interface MotifWindow {
  greetingSvg(id: string, params: { n: string }): string;
  greetingGrund(id: string): string;
  GREETING_ANIM_IDS: string[];
  GREETING_ANIM_EXTRA_CSS: string;
}

/** Top-level `prelude { body }` blocks; a body may hold one more level. */
function cssBlocks(css: string): { prelude: string; body: string }[] {
  return [...css.matchAll(/([^{}]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((m) => ({
    prelude: m[1].trim(),
    body: m[2].trim(),
  }));
}

/** The rules that can apply to `markup`, and the keyframes those rules name. */
function cssFor(markup: string, css: string): string {
  const classes = new Set(
    [...markup.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].trim().split(/\s+/))
  );
  const rules: string[] = [];
  const keyframes = new Map<string, string>();
  for (const { prelude, body } of cssBlocks(css)) {
    const name = /^@keyframes\s+(\S+)$/.exec(prelude)?.[1];
    if (name) {
      keyframes.set(name, `${prelude} { ${body} }`);
      continue;
    }
    if (prelude.startsWith("@")) throw new Error(`unexpected ${prelude} in the motif CSS`);
    const selectors = prelude
      .split(",")
      .map((s) => s.trim())
      .filter((s) => (s.match(/\.[\w-]+/g) ?? []).every((c) => classes.has(c.slice(1))));
    if (selectors.length > 0) rules.push(`${selectors.join(", ")} { ${body} }`);
  }
  const used = rules.join("\n");
  const frames = [...keyframes]
    .filter(([name]) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(used))
    .map(([, block]) => block);
  return [...rules, ...frames].join("\n").replace(/[ \t]*\n\s*/g, "\n");
}

const SVG_COMMANDS = {
  moveTo: "M",
  lineTo: "L",
  quadraticCurveTo: "Q",
  bezierCurveTo: "C",
  closePath: "Z",
} as const;

/** Lettering as one path, set the way a browser sets the <text>. */
function outline(id: string, attributes: string, text: string): string {
  const { x, y, fill, "font-size": size, ...rest } = Object.fromEntries(
    [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]])
  );
  const expected = {
    "text-anchor": "middle",
    "font-family": "Bitter, Georgia, serif",
    "font-weight": "800",
  };
  // An attribute ignored here would silently move or restyle the lettering.
  if (!x || !y || !fill || !size || !isDeepStrictEqual(rest, expected)) {
    throw new Error(`${id}: can't outline <text ${attributes}>`);
  }
  const run = BITTER.layout(text);
  const scale = Number(size) / BITTER.unitsPerEm;
  let left = Number(x) - (run.advanceWidth * scale) / 2;
  let d = "";
  run.glyphs.forEach((glyph, i) => {
    const { xOffset, yOffset, xAdvance } = run.positions[i];
    for (const { command, args } of glyph.path.commands) {
      const points = args.map((value, axis) =>
        axis % 2 === 0
          ? left + (value + xOffset) * scale
          : Number(y) - (value + yOffset) * scale
      );
      d += SVG_COMMANDS[command] + points.map((n) => Number(n.toFixed(2))).join(" ");
    }
    left += xAdvance * scale;
  });
  return `<path d="${d}" fill="${fill}"/>`;
}

function inlineSvg(id: string, rendered: string, css: string): string {
  const [, attributes, body] = /^<svg ([^>]*)>([\s\S]*)<\/svg>$/.exec(rendered) ?? [];
  const colours = /style="([^"]*)"/.exec(attributes ?? "")?.[1];
  if (!body || !colours) throw new Error(`${id}: unexpected markup from greetingSvg`);

  let markup = `<svg xmlns="http://www.w3.org/2000/svg" class="ga a-${id}" viewBox="0 0 320 240">${body}</svg>`;
  for (const colour of colours.split(";")) {
    const [name, value] = colour.split(":");
    markup = markup.replaceAll(`var(${name})`, value);
  }
  markup = markup
    .replace(/<text ([^>]*)>([^<]*)<\/text>/g, (element, attributes: string, text: string) =>
      /\{\w+\}/.test(text)
        ? element.replace("Bitter, Georgia, serif", PLACEHOLDER_FONTS)
        : outline(id, attributes, text)
    )
    .replace(/\s*\n\s*/g, "\n");
  if (/var\(|Georgia/.test(markup)) throw new Error(`${id}: something is not inlined`);
  const head = markup.indexOf(">") + 1;
  return `${markup.slice(0, head)}\n<style>\n${cssFor(markup, css)}\n</style>${markup.slice(head)}\n`;
}

export function compileIllustrations(): CompiledIllustration[] {
  const source = readFileSync(join(SEED_DIR, "motive.html"), "utf8");
  const css = [...source.matchAll(/<style>([\s\S]*?)<\/style>/g)]
    .map((m) => m[1])
    .find((block) => block.includes("@keyframes ga-pop"));
  const script = [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .find((block) => block.includes("window.greetingSvg"));
  if (!css || !script) throw new Error("motive.html: motif blocks not found");

  return Object.entries(PICTURES).map(([id, name]) => {
    // A fresh context each: the ids in a picture then don't depend on the others.
    const window = {} as MotifWindow;
    runInNewContext(script, { window });
    // greetingSvg falls back to the tool wall for an id it doesn't know.
    if (!window.GREETING_ANIM_IDS.includes(id)) throw new Error(`no motif "${id}"`);
    const allCss = `${css}\n${window.GREETING_ANIM_EXTRA_CSS}`.replace(/\/\*[\s\S]*?\*\//g, "");
    const svg = inlineSvg(id, window.greetingSvg(id, { n: "{n}" }), allCss);
    const check = validateGreetingSvg(svg);
    if (!check.ok) throw new Error(`${id}: ${check.message}`);
    return { id, name, tint: window.greetingGrund(id), svg };
  });
}

/** `index.json` as committed. */
export function illustrationIndex(pictures: CompiledIllustration[]): string {
  return `${JSON.stringify(pictures.map(({ id, name, tint }) => ({ id, name, tint })), null, 2)}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pictures = compileIllustrations();
  mkdirSync(ILLUSTRATIONS_DIR, { recursive: true });
  for (const { id, svg } of pictures) writeFileSync(join(ILLUSTRATIONS_DIR, `${id}.svg`), svg);
  writeFileSync(join(ILLUSTRATIONS_DIR, "index.json"), illustrationIndex(pictures));
  const largest = Math.max(...pictures.map(({ svg }) => Buffer.byteLength(svg)));
  console.log(`${pictures.length} pictures, the largest ${(largest / 1024).toFixed(1)} KB`);
}
