// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Checks an uploaded greeting picture (#872, ADM-25). The kiosk and the admin
 * app only ever show it as `<img src="data:image/svg+xml,…">`, where a browser
 * runs no script and loads nothing; this is the second layer, for the day
 * someone opens the file directly or inlines it.
 *
 * Everything is an allowlist: a construct nobody thought of is refused. What
 * is hard to read the same way as every browser does (DTDs, CDATA, CSS
 * escapes, unbalanced CSS) is refused rather than interpreted.
 *
 * The parser is saxes: strict XML 1.0 + namespaces, never expands anything but
 * the five built-in entities and character references, so there is no entity
 * bomb and little room to disagree with a browser's XML parser.
 */

import { SaxesParser } from "saxes";

export type SvgCheck = { ok: true } | { ok: false; message: string };

export const MAX_SVG_BYTES = 100 * 1024;
const MAX_ELEMENTS = 2000;
const MAX_DEPTH = 32;
/** Drawing work after following every reference, see `weigh`. */
const MAX_WORK = 4000;
const MAX_STOPS = 32;
/** A stylesheet applies one value to any number of elements. */
const MAX_CSS_VALUE = 500;
const MAX_ROOT_PX = 10_000;
const PX_PER_UNIT: Record<string, number> = { mm: 3.78, cm: 37.8, in: 96, pt: 1.34, pc: 16 };
/** `animation: a 1s, b 1s, …` on every element adds up. */
const MAX_ANIMATIONS = 4;
const MAX_STYLE_DEMANDS = 500;
/** Each is tried on every element. */
const MAX_SELECTORS = 1000;
/** A browser puts the variable's whole value in for each of them. */
const MAX_VARS = 8;
const MAX_RULE_REFS = 10;
/** Above this a number is no drawing any more, but a way to stall a renderer. */
const MAX_NUMBER = 100_000;

export const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const words = (list: string) => new Set(list.trim().split(/\s+/));

const ELEMENTS = words(`
  svg g path rect circle ellipse line polyline polygon text tspan defs
  linearGradient radialGradient stop clipPath mask use style`);

/** Styling that is valid both as an attribute and as a CSS property. */
const PRESENTATION = `
  transform transform-origin transform-box fill fill-opacity fill-rule stroke
  stroke-width stroke-linecap stroke-linejoin stroke-miterlimit
  stroke-dasharray stroke-dashoffset stroke-opacity opacity color display
  visibility overflow clip-path clip-rule mask mask-type paint-order
  shape-rendering text-rendering color-interpolation stop-color
  stop-opacity font-family font-size font-weight font-style font-variant
  font-stretch letter-spacing word-spacing text-anchor text-decoration
  dominant-baseline alignment-baseline baseline-shift`;

const SHAPES = words("path rect circle ellipse line polyline polygon");

/** Only as attributes: from a stylesheet their cost can't be told. */
const GEOMETRY = words(`
  d points x y x1 y1 x2 y2 cx cy r rx ry width height dx dy`);

const ATTRIBUTES = words(`${PRESENTATION}
  ${[...GEOMETRY].join(" ")}
  id class style fx fy fr rotate pathLength
  textLength lengthAdjust gradientUnits gradientTransform spreadMethod offset
  clipPathUnits maskUnits maskContentUnits viewBox
  preserveAspectRatio`);

/** Attributes that are only ever read as plain text, never as CSS or a URL. */
const PLAIN_TEXT = words("id class");

const PROPERTIES = words(`${PRESENTATION}
  translate scale rotate font line-height text-align white-space
  animation animation-name animation-duration
  animation-delay animation-timing-function animation-iteration-count
  animation-direction animation-fill-mode animation-play-state
  animation-composition offset offset-path offset-distance offset-rotate
  offset-anchor offset-position
  -inkscape-font-specification -inkscape-stroke`);

/**
 * What drawing programs write into every file, accepted with exactly these
 * values: they switch an effect off, or change nothing in a picture.
 * Notes and editor settings are cut out before (svg_clean.ts).
 */
const LEFTOVER_VALUES = new Map([
  ["enable-background", /^\s*(accumulate|new|new(\s+\d{1,5}(\.\d{1,6})?(px)?){4})\s*$/],
  ["baseProfile", /^(none|full|basic|tiny)$/],
  ["filter", /^\s*none\s*$/],
  ["marker", /^\s*none\s*$/],
  ["marker-start", /^\s*none\s*$/],
  ["marker-mid", /^\s*none\s*$/],
  ["marker-end", /^\s*none\s*$/],
  ["vector-effect", /^\s*none\s*$/],
  ["mix-blend-mode", /^\s*normal\s*$/],
  ["isolation", /^\s*auto\s*$/],
  ["version", /^(1\.[012]|2(\.0)?)$/],
  ["role", /^(img|presentation|none|graphics-(document|object|symbol))$/],
  ["aria-hidden", /^(true|false)$/],
  ["focusable", /^(true|false|auto)$/],
  ["xml:space", /^(default|preserve)$/],
]);

/** `url` is handled on its own; anything else that could load is not here. */
const FUNCTIONS = words(`
  var calc min max clamp cubic-bezier steps linear matrix matrix3d translate
  translatex translatey translatez translate3d rotate rotatex rotatey rotatez
  rotate3d scale scalex scaley scalez scale3d skew skewx skewy inset circle
  ellipse polygon path rgb rgba hsl hsla`);

/**
 * Values the count of the work reads numbers from. Only what a browser reads
 * the same way: what it ignores or converts would cost more than we count.
 */
const NUMBER = "(?:\\d+(?:\\.\\d*)?|\\.\\d+)";
const LENGTHS = new RegExp(`^\\s*([-+]?${NUMBER}(e[-+]?\\d+)?(px|%)?(\\s*,\\s*|\\s+|$))*$`, "i");
const STRICT_VALUES = new Map([
  ...[...GEOMETRY].map((name): [string, RegExp] => [name, LENGTHS]),
  ["d", /^[\s,\d.+\-MZLHVCSQTAE]*$/i],
  ["points", /^[\s,\d.+\-E]*$/i],
  ["pathLength", /^(?=.*[1-9])(\d{1,6}(\.\d{1,6})?|\.\d{1,6})$/],
  ["stroke-dasharray", new RegExp(`^\\s*(none\\s*|(${NUMBER}(px)?(\\s*,\\s*|\\s+|$))+)$`)],
  ["font-size", new RegExp(`^\\s*${NUMBER}(px)?\\s*$`)],
  [
    "font",
    new RegExp(
      `^\\s*((normal|italic|oblique|small-caps|bold|bolder|lighter|\\d{1,4})\\s+)*${NUMBER}px(\\s*/\\s*${NUMBER}(px)?)?\\s+[\\w\\s",'-]+$`
    ),
  ],
]);

/**
 * A pattern that tries every sibling or a whole tree per element (`~`, `+`,
 * :is, :not, :has) stalls a browser with a few hundred elements.
 */
const COMPOUND = ((name) => {
  const nth = "(?:odd|even|\\d{1,4}|[-+]?\\d{0,4}n(?: *[-+] *\\d{1,4})?)";
  const pseudo = `:(?:root|(?:first|last)-(?:child|of-type)|nth-(?:child|of-type)\\( *${nth} *\\))`;
  return `(?=[\\w*.#:])(?:\\*|${name})?(?:[.#]${name}|${pseudo})*`;
})("[A-Za-z_-][\\w-]*");
const SELECTOR = new RegExp(`^${COMPOUND}(?:(?:[ \\t\\r\\n]*>[ \\t\\r\\n]*|[ \\t\\r\\n]+)${COMPOUND}){0,4}$`);

/** Carries the message for the admin out of the parser's callbacks. */
export class Refused extends Error {}

export function refuse(message: string): never {
  throw new Refused(message);
}

/** File content goes into a toast: keep it short and on one line. */
function quote(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return `«${line.length > 40 ? `${line.slice(0, 40)}…` : line}»`;
}

/** What the values of one element or one CSS rule ask of the browser. */
interface Demand {
  /** Ids it pulls in: `href`, `url(#…)`. */
  refs: string[];
  /** Dashes per unit of path length; 0 = not dashed. */
  dashes: number;
  fontSize: number;
}

const noDemand = (): Demand => ({ refs: [], dashes: 0, fontSize: 24 });

interface Node {
  name: string;
  id: string | null;
  classes: Set<string>;
  children: Node[];
  demand: Demand;
  text: string;
  attributes: Map<string, string>;
}

/** A stylesheet rule that demands something; `classes: null` = any element. */
interface StyleDemand {
  classes: string[] | null;
  demand: Demand;
}

/** Reads `(#id)` at the start of `text`, the brackets of a `url`. */
function localUrl(text: string): RegExpExecArray {
  const local = /^\(\s*(["']?)#([A-Za-z_][\w.:-]*)\1\s*\)/.exec(text);
  if (!local) {
    refuse("url() darf nur auf ein Element im Bild zeigen, z.B. url(#verlauf).");
  }
  return local;
}

/**
 * Checks one attribute or CSS value and adds what it asks for to `demand`.
 * Works on the decoded value, i.e. what the browser's CSS parser gets.
 */
function checkValue(name: string, value: string, demand: Demand): void {
  // An escape spells a function name or keyword without its letters: u\72l(.
  if (value.includes("\\")) {
    refuse(`Ein Backslash ist nicht erlaubt (in ${quote(name)}).`);
  }
  if (STRICT_VALUES.get(name)?.test(value) === false) {
    refuse(`Der Wert ${quote(value)} ist bei ${quote(name)} nicht erlaubt, nur einfache Zahlen (px).`);
  }
  if (value.split(/var\(/i).length > MAX_VARS + 1) {
    refuse(`${quote(name)} darf höchstens ${MAX_VARS} CSS-Variablen verwenden.`);
  }
  // `inherit`, or a variable holding it, repeats a mask on every level without
  // naming it, and the count of the work would miss it.
  if (name === "mask" && !/^\s*(none|url\([^)]*\))\s*$/i.test(value)) {
    refuse("«mask» darf nur none oder url(#…) sein.");
  }
  if (
    name === "clip-path" &&
    !/^\s*(none|(url|inset|circle|ellipse|polygon)\([^()]*\))\s*$/i.test(value)
  ) {
    refuse("«clip-path» darf nur none, url(#…) oder eine einfache Form sein.");
  }
  let refers = false;
  // From each bracket back to its name: matching the name first would be
  // quadratic in a long value without brackets.
  for (let at = value.indexOf("("); at >= 0; at = value.indexOf("(", at + 1)) {
    let start = at;
    while (start > 0 && /[\w-]/.test(value[start - 1])) start--;
    const fn = value.slice(start, at).toLowerCase();
    if (fn === "url") {
      demand.refs.push(localUrl(value.slice(at))[2]);
      refers = true;
    } else if (fn !== "" && !FUNCTIONS.has(fn)) {
      refuse(`${quote(`${fn}()`)} ist nicht erlaubt (in ${quote(name)}).`);
    }
  }
  if (!refers) checkNumbers(name, value, demand);
}

function numbersIn(value: string): number[] {
  return (value.match(/(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
}

function checkNumbers(name: string, value: string, demand: Demand): void {
  // Hex colours are no numbers: #100000.
  const numbers = numbersIn(value.replace(/#[\w-]+/g, " "));
  if (numbers.some((n) => n > MAX_NUMBER)) {
    refuse(`Eine Zahl in ${quote(name)} ist zu gross.`);
  }
  if (name === "stroke-dasharray" && numbers.length > 0) {
    const sum = numbers.reduce((a, b) => a + b, 0);
    if (sum === 0) refuse("Bei «stroke-dasharray» dürfen nicht alle Zahlen null sein.");
    demand.dashes = Math.max(demand.dashes, numbers.length / sum);
  }
  if (name === "font-size" || name === "font") {
    demand.fontSize = Math.max(demand.fontSize, ...numbers.map((n) => n * 1.5));
  }
}

function checkDeclarations(
  block: string,
  inKeyframes: boolean,
  demand: Demand
): void {
  for (const declaration of block.split(";")) {
    if (declaration.trim() === "") continue;
    const colon = declaration.indexOf(":");
    if (colon < 0) refuse(`CSS nicht lesbar bei ${quote(declaration)}.`);
    const name = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1);
    const custom = /^--[\w-]+$/.test(name);
    if (LEFTOVER_VALUES.get(name)?.test(value)) continue;
    if (!custom && !PROPERTIES.has(name.toLowerCase())) {
      refuse(`Die CSS-Eigenschaft ${quote(name)} ist nicht erlaubt.`);
    }
    if (value.length > MAX_CSS_VALUE) {
      refuse(`Der Wert von ${quote(name)} ist zu lang.`);
    }
    // Commas inside cubic-bezier(…) don't count.
    const items = value.replace(/\([^()]*\)/g, "").split(",").length;
    if (/^(animation|--)/i.test(name) && items > MAX_ANIMATIONS) {
      refuse(`${quote(name)} darf höchstens ${MAX_ANIMATIONS} Werte haben.`);
    }
    // On the way between two values, and beyond them with a bouncing easing,
    // dashes get as short and text as big as they like.
    if (inKeyframes && /^(stroke-dasharray|font|font-size)$/i.test(name)) {
      refuse(
        `${quote(name)} ist in @keyframes nicht erlaubt. Tipp: stroke-dashoffset oder transform bewegen.`
      );
    }
    // Variables made of variables double in size with every step.
    if (custom && /var\(/i.test(value)) {
      refuse(`Die CSS-Variable ${quote(name)} darf keine andere Variable verwenden.`);
    }
    const before = demand.refs.length;
    checkValue(custom ? name : name.toLowerCase(), value, demand);
    // Where a variable or a keyframe ends up can't be told, so neither can
    // what the reference costs to render.
    if (demand.refs.length > before && (custom || inKeyframes)) {
      refuse(`url() ist in ${custom ? "CSS-Variablen" : "@keyframes"} nicht erlaubt.`);
    }
  }
}

/**
 * A `;`, `{` or `}` inside brackets ends nothing for a browser: in
 * `.a{z:is(;}.q){mask:url(#m)}` the mask belongs to `.a`. With every bracket
 * closed before the next of them, splitting at them reads the same as it does.
 */
function checkBrackets(css: string): void {
  let depth = 0;
  for (const char of css) {
    if (char === "(") depth++;
    else if (char === ")") depth--;
    if (depth < 0 || char === "[" || char === "]" || (depth > 0 && /[;{}]/.test(char))) {
      refuse("CSS nicht lesbar: die Klammern gehen nicht auf.");
    }
  }
  if (depth !== 0) refuse("CSS nicht lesbar: die Klammern gehen nicht auf.");
}

/**
 * Comments out, strings checked, in one left-to-right pass as a browser reads
 * them: in two passes `"/*"` could hide what stands between two strings.
 */
export function normalizeCss(css: string): string {
  if (css.includes("\\")) refuse("Ein Backslash ist im CSS nicht erlaubt.");
  if (css.includes("<")) refuse("Ein «<» ist im CSS nicht erlaubt.");
  let clean = "";
  let at = 0;
  for (;;) {
    const length = css.slice(at).search(/["']|\/\*|url\(/i);
    if (length < 0) {
      clean += css.slice(at);
      checkBrackets(clean);
      return clean;
    }
    clean += css.slice(at, at + length);
    at += length;
    if (/[Uu]/.test(css[at])) {
      // An unquoted url runs to its bracket whatever it holds: in `url(#a/*)`
      // the comment never opens, and what follows is live CSS.
      const token = css.slice(at, at + 3) + localUrl(css.slice(at + 3))[0];
      clean += token;
      at += token.length;
      continue;
    }
    const comment = css[at] === "/";
    const end = comment ? css.indexOf("*/", at + 2) : css.indexOf(css[at], at + 1);
    if (end < 0) {
      refuse("CSS nicht lesbar: ein Kommentar oder Text wird nicht geschlossen.");
    }
    if (comment) {
      clean += " ";
      at = end + 2;
      continue;
    }
    const text = css.slice(at + 1, end);
    // Font names, a path, an id: nothing that could look like CSS structure.
    if (!/^[\w .,#+-]*$/.test(text)) {
      refuse(`Der Text ${quote(text)} ist im CSS nicht erlaubt.`);
    }
    clean += `"${text}"`;
    at = end + 1;
  }
}

const KEYFRAMES = /^@(?:-webkit-)?keyframes\s+[A-Za-z_-][\w-]*$/;

function checkStylesheet(source: string, countSelectors: (n: number) => void): StyleDemand[] {
  const css = normalizeCss(source);
  const demands: StyleDemand[] = [];
  let at = 0;
  /** Text up to the next brace, which must be `brace`. */
  const until = (brace: "{" | "}"): string => {
    const length = css.slice(at).search(/[{}]/);
    if (length < 0 || css[at + length] !== brace) {
      refuse("CSS nicht lesbar: die geschweiften Klammern gehen nicht auf.");
    }
    const text = css.slice(at, at + length);
    at += length + 1;
    return text;
  };

  while (css.slice(at).trim() !== "") {
    // @import and @font-face load, @media hides from the preview what the
    // kiosk shows; @keyframes is the only one a picture needs.
    const rule = /^\s*@[\w-]*/.exec(css.slice(at));
    if (rule && !/^\s*@(-webkit-)?keyframes$/.test(rule[0])) {
      refuse(`${quote(rule[0])} ist im CSS nicht erlaubt, nur @keyframes.`);
    }
    const prelude = until("{").trim();
    if (rule) {
      if (!KEYFRAMES.test(prelude)) refuse(`CSS nicht lesbar bei ${quote(prelude)}.`);
      while (!/^\s*\}/.test(css.slice(at))) {
        const stop = until("{").trim();
        if (!/^(?:from|to|[\d.]+%)(?:\s*,\s*(?:from|to|[\d.]+%))*$/i.test(stop)) {
          refuse(`CSS nicht lesbar bei ${quote(stop)}.`);
        }
        checkDeclarations(until("}"), true, noDemand());
      }
      until("}");
      continue;
    }
    const selectors = prelude.split(",").map((s) => s.trim());
    countSelectors(selectors.length);
    for (const selector of selectors) {
      if (!SELECTOR.test(selector)) {
        refuse(`Der CSS-Selektor ${quote(selector)} ist nicht erlaubt.`);
      }
    }
    const demand = noDemand();
    checkDeclarations(until("}"), false, demand);
    if (demand.refs.length === 0 && demand.dashes === 0) {
      // The size of text only counts where it is dashed, and it inherits.
      if (demand.fontSize > noDemand().fontSize) demands.push({ classes: [], demand });
      continue;
    }
    for (const selector of selectors) {
      const last = selector.split(/[\s>]+/).pop() ?? "";
      const classes = last.match(/\.[\w-]+/g);
      // Matching more elements than the browser does only overestimates.
      const any = !classes || classes.length > 10;
      if (demands.length >= MAX_STYLE_DEMANDS || demand.refs.length > MAX_RULE_REFS) {
        refuse("Das CSS hat zu viele Regeln mit url() oder stroke-dasharray.");
      }
      demands.push({ classes: any ? null : classes.map((c) => c.slice(1)), demand });
    }
  }
  return demands;
}

/**
 * How much there is to draw in one element, without its children: 1 for a
 * plain shape, more for long paths, text and dashes. Rough and on the high
 * side; MAX_WORK is set so that the worst picture paints in about a second.
 */
function weigh(node: Node, dashes: number, fontSize: number): number {
  const { attributes, text } = node;
  // Its text is no drawing, but a <use> repeats the element all the same.
  if (node.name === "style") return 1;
  let work = 1 + text.length / 5;
  let size = 0;
  for (const [name, value] of attributes) {
    if (PLAIN_TEXT.has(name)) continue;
    work += value.length / 50;
    if (dashes === 0 || !GEOMETRY.has(name)) continue;
    const numbers = numbersIn(value);
    let sum = numbers.reduce((a, b) => a + b, 0) * (value.includes("%") ? 4 : 1);
    // A smooth curve mirrors the last control point, which can be far away.
    if (/[st]/i.test(value)) sum *= 1 + numbers.length / 2;
    // A `z` draws all the way back to the start without a number.
    if (name === "d") sum *= value.split(/z/i).length;
    size += sum;
  }
  if (dashes > 0) {
    const pathLength = attributes.get("pathLength");
    // An arc is at most 2π times as long as the numbers that describe it.
    const length =
      pathLength !== undefined
        ? Number(pathLength)
        : size * 7 + text.length * 10 * fontSize;
    work += (length * dashes) / 100;
  }
  return work;
}

/**
 * Follows every reference and adds up what a browser draws: twenty nested
 * `<use>` pairs are a million shapes in 2 KB ("billion laughs"), and masks
 * inside masks do the same.
 */
function checkWork(
  root: Node,
  all: Node[],
  styles: StyleDemand[]
): void {
  const byId = new Map<string, Node>();
  for (const node of all) {
    if (node.id === null) continue;
    if (byId.has(node.id)) refuse(`Die id ${quote(node.id)} kommt mehrmals vor.`);
    byId.set(node.id, node);
  }
  const target = (id: string): Node =>
    byId.get(id) ??
    refuse(`Das Bild verweist auf ${quote(`#${id}`)}, das es darin nicht gibt.`);
  const applied = new Map<Node, StyleDemand[]>(
    all.map((node) => [
      node,
      styles.filter((s) => s.classes === null || s.classes.some((c) => node.classes.has(c))),
    ])
  );
  const fontSize = [...styles, ...all].reduce((max, s) => Math.max(max, s.demand.fontSize), 0);

  // Dashes inherit, into children and into what a <use> repeats. The finest
  // first, so that each element is settled the first time it is reached.
  const dashes = new Map<Node, number>();
  const own = (node: Node) =>
    (applied.get(node) ?? []).reduce(
      (max, s) => Math.max(max, s.demand.dashes),
      node.demand.dashes
    );
  const dashed = all.map((node) => ({ node, density: own(node) }));
  for (const { node: start, density } of dashed.sort((a, b) => b.density - a.density)) {
    const reach = density > 0 ? [start] : [];
    for (let node = reach.pop(); node; node = reach.pop()) {
      if (dashes.has(node)) continue;
      dashes.set(node, density);
      reach.push(...node.children);
      if (node.name === "use") reach.push(...node.demand.refs.map(target));
    }
  }

  const cost = new Map<Node, number>();
  const open = new Set<Node>();
  const visit = (node: Node): number => {
    const known = cost.get(node);
    if (known !== undefined) return known;
    if (open.has(node)) {
      refuse(`Die Verweise im Bild drehen sich im Kreis (bei ${quote(node.id ?? node.name)}).`);
    }
    open.add(node);
    let sum = weigh(node, dashes.get(node) ?? 0, fontSize);
    for (const child of node.children) sum += visit(child);
    for (const { demand } of [node, ...(applied.get(node) ?? [])]) {
      for (const id of demand.refs) {
        const node = target(id);
        // A mask is painted into a layer of its own.
        sum += visit(node) + (node.name === "mask" ? 10 : 0);
      }
    }
    open.delete(node);
    if (sum > MAX_WORK) {
      refuse("Das Bild ist zu aufwendig: zu lange Pfade, zu feine Striche oder zu viele Wiederholungen (use, mask, clipPath).");
    }
    cost.set(node, sum);
    return sum;
  };
  visit(root);
}

export const xmlError = (line: number) =>
  `Die Datei ist kein gültiges SVG (XML-Fehler in Zeile ${line}).`;

function check(svg: string): void {
  if (Buffer.byteLength(svg, "utf8") > MAX_SVG_BYTES) {
    refuse("Das Bild ist grösser als 100 KB.");
  }
  // A lone surrogate makes encodeURIComponent throw on the kiosk.
  if (Buffer.from(svg, "utf8").toString("utf8") !== svg) {
    refuse("Das Bild enthält ungültige Zeichen.");
  }

  const parser = new SaxesParser({ xmlns: true });
  const all: Node[] = [];
  const stack: Node[] = [];
  let root: Node | null = null;

  parser.on("error", () => {
    refuse(xmlError(parser.line));
  });
  parser.on("xmldecl", ({ version, encoding }) => {
    // Another encoding would make the browser read other characters than we did.
    if (version !== "1.0" || (encoding && encoding.toLowerCase() !== "utf-8")) {
      refuse("Das Bild muss als UTF-8 gespeichert sein.");
    }
  });
  parser.on("doctype", () => refuse("Eine DOCTYPE-Zeile ist nicht erlaubt."));
  parser.on("processinginstruction", ({ target }) =>
    refuse(`Die Anweisung ${quote(`<?${target}?>`)} ist nicht erlaubt.`)
  );
  parser.on("cdata", () => refuse("Ein CDATA-Abschnitt ist nicht erlaubt."));
  parser.on("comment", (text) => {
    // An HTML parser ends `<!-->` early and would read the rest as markup.
    if (/[<>]/.test(text)) refuse("Ein Kommentar darf kein «<» oder «>» enthalten.");
  });

  parser.on("opentag", (tag) => {
    const { name } = tag;
    const inside = stack[stack.length - 1]?.name;
    if (tag.prefix !== "" || !ELEMENTS.has(name)) {
      const smil = /^(animate|set$)/i.test(tag.local);
      refuse(
        `Das Element ${quote(`<${name}>`)} ist nicht erlaubt.` +
          (smil ? " Bewegung geht nur mit CSS (@keyframes)." : "")
      );
    }
    if (tag.uri !== SVG_NS) refuse(`Dem Bild fehlt xmlns="${SVG_NS}".`);
    if ((name === "svg") !== (stack.length === 0)) {
      refuse(
        name === "svg"
          ? "Ein <svg> im <svg> ist nicht erlaubt."
          : "Die Datei beginnt nicht mit <svg>."
      );
    }
    if (inside === "style") refuse("In <style> darf nur CSS stehen.");
    if (stack.length >= MAX_DEPTH) refuse("Das Bild ist zu tief verschachtelt.");
    if (all.length >= MAX_ELEMENTS) {
      refuse(`Das Bild hat mehr als ${MAX_ELEMENTS} Elemente.`);
    }

    const node: Node = {
      name,
      id: tag.attributes.id?.value ?? null,
      classes: new Set(tag.attributes.class?.value.split(/[ \t\r\n]+/)),
      children: [],
      demand: noDemand(),
      text: "",
      attributes: new Map(Object.values(tag.attributes).map((a) => [a.name, a.value])),
    };
    for (const attribute of Object.values(tag.attributes)) {
      checkAttribute(name, attribute, node.demand);
    }
    if (name === "svg") {
      const box = tag.attributes.viewBox?.value.trim().split(/[\s,]+/).join(" ");
      if (box !== "0 0 320 240") refuse('Das Bild braucht viewBox="0 0 320 240".');
      root = node;
    }
    const parent = stack[stack.length - 1];
    parent?.children.push(node);
    // Everything painted with a gradient pays for each of its stops.
    if (name === "stop" && parent && parent.children.length > MAX_STOPS) {
      refuse(`Ein Verlauf darf höchstens ${MAX_STOPS} Farben haben.`);
    }
    stack.push(node);
    all.push(node);
  });
  parser.on("text", (text) => {
    const parent = stack[stack.length - 1];
    if (parent) parent.text += text.trim() === "" ? "" : text;
  });
  parser.on("closetag", () => void stack.pop());

  parser.write(svg).close();
  if (!root) refuse("Die Datei ist kein SVG.");

  // Sheet by sheet: a browser never joins two <style> elements either.
  let selectors = 0;
  const countSelectors = (n: number) => {
    selectors += n;
    if (selectors > MAX_SELECTORS) refuse(`Das CSS hat mehr als ${MAX_SELECTORS} Selektoren.`);
  };
  const styles = all
    .filter((n) => n.name === "style")
    .flatMap((n) => checkStylesheet(n.text, countSelectors));
  checkWork(root, all, styles);
}

function checkAttribute(
  element: string,
  attribute: { name: string; prefix: string; uri: string; value: string },
  demand: Demand
): void {
  const { name, prefix, uri, value } = attribute;
  if (name === "xmlns") return; // the element's own namespace is checked
  if (name === "xmlns:xlink") {
    if (value !== XLINK_NS) refuse("xmlns:xlink zeigt auf den falschen Namensraum.");
    return;
  }
  if (prefix === "xmlns") {
    refuse(
      `Der Namensraum ${quote(name)} ist nicht erlaubt. Tipp: als «einfaches SVG» exportieren.`
    );
  }
  if (LEFTOVER_VALUES.get(name)?.test(value)) return;
  // How big the file opens on its own, in whatever unit; an <img> has its size.
  if (element === "svg" && (name === "width" || name === "height")) {
    const [, size, unit] = /^(\d{1,5}(?:\.\d{1,9})?)(px|mm|cm|in|pt|pc|%)?$/.exec(value) ?? [];
    if (size === undefined || Number(size) * (PX_PER_UNIT[unit ?? "px"] ?? 1) > MAX_ROOT_PX) {
      refuse(`${quote(name)} des Bildes muss eine Grösse bis ${MAX_ROOT_PX} px sein.`);
    }
    return;
  }
  if (name === "href" || (name === "xlink:href" && uri === XLINK_NS)) {
    if (!["use", "linearGradient", "radialGradient"].includes(element)) {
      refuse(`${quote(name)} ist bei <${element}> nicht erlaubt.`);
    }
    const local = /^#([A-Za-z_][\w.:-]*)$/.exec(value);
    if (!local) {
      refuse(`${quote(name)} darf nur auf ein Element im Bild zeigen (#…), nicht auf ${quote(value)}.`);
    }
    demand.refs.push(local[1]);
    return;
  }
  if (element === "style") {
    if (name === "type" && value === "text/css") return;
    if (name !== "id") refuse(`Das Attribut ${quote(name)} ist bei <style> nicht erlaubt.`);
  }
  if (!ATTRIBUTES.has(name)) {
    refuse(`Das Attribut ${quote(name)} ist nicht erlaubt (bei <${element}>).`);
  }
  if (PLAIN_TEXT.has(name)) return;
  // Elsewhere a browser ignores it, and the dashes are as many as without.
  if (name === "pathLength" && !SHAPES.has(element)) {
    refuse(`Das Attribut «pathLength» ist bei <${element}> nicht erlaubt.`);
  }
  if (name === "style") {
    const css = normalizeCss(value);
    if (/[{}@]/.test(css)) refuse("CSS nicht lesbar in einem style-Attribut.");
    checkDeclarations(css, false, demand);
    return;
  }
  checkValue(name, value, demand);
}

/** `message` is German and names the reason; it is shown to the admin as is. */
export function validateGreetingSvg(svg: string): SvgCheck {
  try {
    check(svg);
    return { ok: true };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, message: e.message };
    throw e;
  }
}
