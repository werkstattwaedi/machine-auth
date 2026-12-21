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
/** Elements after following every reference: `<use>` and masks multiply. */
const MAX_RENDERED = 10_000;
const MAX_STYLE_REFS = 500;
/** Above this a number is no drawing any more, but a way to stall a renderer. */
const MAX_NUMBER = 100_000;
/** Shorter dashes cost the renderer millions of segments. */
const MIN_DASH = 0.1;

const SVG_NS = "http://www.w3.org/2000/svg";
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
  vector-effect shape-rendering text-rendering color-interpolation stop-color
  stop-opacity font-family font-size font-weight font-style font-variant
  font-stretch letter-spacing word-spacing text-anchor text-decoration
  dominant-baseline alignment-baseline baseline-shift x y cx cy r rx ry width
  height d`;

const ATTRIBUTES = words(`${PRESENTATION}
  id class style x1 y1 x2 y2 fx fy fr dx dy rotate points pathLength
  textLength lengthAdjust gradientUnits gradientTransform spreadMethod offset
  clipPathUnits maskUnits maskContentUnits viewBox version
  preserveAspectRatio role aria-label aria-hidden focusable data-name`);

/** Attributes that are only ever read as plain text, never as CSS or a URL. */
const PLAIN_TEXT = words("id class aria-label data-name");

const PROPERTIES = words(`${PRESENTATION}
  translate scale rotate font line-height text-align white-space
  mix-blend-mode isolation animation animation-name animation-duration
  animation-delay animation-timing-function animation-iteration-count
  animation-direction animation-fill-mode animation-play-state
  animation-composition offset offset-path offset-distance offset-rotate
  offset-anchor offset-position`);

/** `url` is handled on its own; anything else that could load is not here. */
const FUNCTIONS = words(`
  var calc min max clamp cubic-bezier steps linear matrix matrix3d translate
  translatex translatey translatez translate3d rotate rotatex rotatey rotatez
  rotate3d scale scalex scaley scalez scale3d skew skewx skewy inset circle
  ellipse polygon path rgb rgba hsl hsla not is where nth-child
  nth-last-child nth-of-type nth-last-of-type`);

/** Carries the message for the admin out of the parser's callbacks. */
class Refused extends Error {}

function refuse(message: string): never {
  throw new Refused(message);
}

/** File content goes into a toast: keep it short and on one line. */
function quote(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return `«${line.length > 40 ? `${line.slice(0, 40)}…` : line}»`;
}

interface Node {
  name: string;
  id: string | null;
  classes: Set<string>;
  children: Node[];
  /** Ids this element pulls in: `href`, `url(#…)`. */
  refs: string[];
  css: string;
}

/** A stylesheet rule that references an id; `classes: null` = any element. */
interface StyleRef {
  classes: string[] | null;
  ref: string;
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
 * Checks one attribute or CSS value and returns the ids it references.
 * Works on the decoded value, i.e. what the browser's CSS parser gets.
 */
function checkValue(name: string, value: string): string[] {
  // An escape spells a function name or keyword without its letters: u\72l(.
  if (value.includes("\\")) {
    refuse(`Ein Backslash ist nicht erlaubt (in ${quote(name)}).`);
  }
  const refs: string[] = [];
  // From each bracket back to its name: matching the name first would be
  // quadratic in a long value without brackets.
  for (let at = value.indexOf("("); at >= 0; at = value.indexOf("(", at + 1)) {
    let start = at;
    while (start > 0 && /[\w-]/.test(value[start - 1])) start--;
    const fn = value.slice(start, at).toLowerCase();
    if (fn === "url") {
      refs.push(localUrl(value.slice(at))[2]);
    } else if (fn !== "" && !FUNCTIONS.has(fn)) {
      refuse(`${quote(`${fn}()`)} ist nicht erlaubt (in ${quote(name)}).`);
    }
  }
  if (refs.length === 0) checkNumbers(name, value);
  return refs;
}

function checkNumbers(name: string, value: string): void {
  // Hex colours are no numbers: #100000.
  const numbers = (
    value.replace(/#[\w-]+/g, " ").match(/(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ??
    []
  ).map(Number);
  if (numbers.some((n) => n > MAX_NUMBER)) {
    refuse(`Eine Zahl in ${quote(name)} ist zu gross.`);
  }
  if (name === "stroke-dasharray" && numbers.some((n) => n > 0 && n < MIN_DASH)) {
    refuse("Die Striche in «stroke-dasharray» sind zu kurz (mindestens 0.1).");
  }
  if (name === "stroke-dasharray" && value.includes("(")) {
    refuse("In «stroke-dasharray» sind nur Zahlen erlaubt.");
  }
  // pathLength rescales the dashes, so a huge one shortens them the same way.
  if (name === "pathLength" && numbers.some((n) => n > 1000)) {
    refuse("«pathLength» darf höchstens 1000 sein.");
  }
}

function checkDeclarations(block: string, inKeyframes: boolean): string[] {
  const refs: string[] = [];
  for (const declaration of block.split(";")) {
    if (declaration.trim() === "") continue;
    const colon = declaration.indexOf(":");
    if (colon < 0) refuse(`CSS nicht lesbar bei ${quote(declaration)}.`);
    const name = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1);
    const custom = /^--[\w-]+$/.test(name);
    if (!custom && !PROPERTIES.has(name.toLowerCase())) {
      refuse(`Die CSS-Eigenschaft ${quote(name)} ist nicht erlaubt.`);
    }
    // Variables made of variables double in size with every step.
    if (custom && /var\(/i.test(value)) {
      refuse(`Die CSS-Variable ${quote(name)} darf keine andere Variable verwenden.`);
    }
    const found = checkValue(custom ? name : name.toLowerCase(), value);
    // Where a variable or a keyframe ends up can't be told, so neither can
    // what the reference costs to render.
    if (found.length > 0 && (custom || inKeyframes)) {
      refuse(`url() ist in ${custom ? "CSS-Variablen" : "@keyframes"} nicht erlaubt.`);
    }
    refs.push(...found);
  }
  return refs;
}

/**
 * Comments out, strings checked, in one left-to-right pass as a browser reads
 * them: in two passes `"/*"` could hide what stands between two strings.
 */
function normalizeCss(css: string): string {
  if (css.includes("\\")) refuse("Ein Backslash ist im CSS nicht erlaubt.");
  if (css.includes("<")) refuse("Ein «<» ist im CSS nicht erlaubt.");
  let clean = "";
  let at = 0;
  for (;;) {
    const length = css.slice(at).search(/["']|\/\*|url\(/i);
    if (length < 0) return clean + css.slice(at);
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

function checkStylesheet(source: string): StyleRef[] {
  const css = normalizeCss(source);
  const refs: StyleRef[] = [];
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
        checkDeclarations(until("}"), true);
      }
      until("}");
      continue;
    }
    if (!/^[\w\s.#*>+~,:()-]+$/.test(prelude)) {
      refuse(`Der CSS-Selektor ${quote(prelude)} ist nicht erlaubt.`);
    }
    if (checkValue("CSS-Selektor", prelude).length > 0) {
      refuse(`Der CSS-Selektor ${quote(prelude)} ist nicht erlaubt.`);
    }
    for (const ref of checkDeclarations(until("}"), false)) {
      for (const selector of prelude.split(",")) {
        const last = selector.trim().split(/[\s>+~]+/).pop() ?? "";
        const classes = last.match(/\.[\w-]+/g);
        // Matching more elements than the browser does only overestimates.
        const any = !classes || classes.length > 10 || prelude.includes("(");
        if (refs.length >= MAX_STYLE_REFS) {
          refuse("Das CSS verweist zu oft auf andere Elemente (url).");
        }
        refs.push({ classes: any ? null : classes.map((c) => c.slice(1)), ref });
      }
    }
  }
  return refs;
}

/**
 * Follows every reference and counts what a browser draws: twenty nested
 * `<use>` pairs are a million shapes in 2 KB ("billion laughs"), and masks
 * inside masks do the same.
 */
function checkReferences(root: Node, all: Node[], styleRefs: StyleRef[]): void {
  const byId = new Map<string, Node>();
  for (const node of all) {
    if (node.id === null) continue;
    if (byId.has(node.id)) refuse(`Die id ${quote(node.id)} kommt mehrmals vor.`);
    byId.set(node.id, node);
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
    let sum = 1;
    for (const child of node.children) sum += visit(child);
    const refs = node.refs.concat(
      styleRefs
        .filter((s) => s.classes === null || s.classes.some((c) => node.classes.has(c)))
        .map((s) => s.ref)
    );
    for (const id of refs) {
      const target = byId.get(id);
      if (!target) refuse(`Das Bild verweist auf ${quote(`#${id}`)}, das es darin nicht gibt.`);
      sum += visit(target);
    }
    open.delete(node);
    if (sum > MAX_RENDERED) {
      refuse("Das Bild ist zu aufwendig: es wiederholt sich zu oft (use, mask oder clipPath).");
    }
    cost.set(node, sum);
    return sum;
  };
  visit(root);
}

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
    refuse(`Die Datei ist kein gültiges SVG (XML-Fehler in Zeile ${parser.line}).`);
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
    if (stack[stack.length - 1]?.name === "style") {
      refuse("In <style> darf nur CSS stehen.");
    }
    if (stack.length >= MAX_DEPTH) refuse("Das Bild ist zu tief verschachtelt.");
    if (all.length >= MAX_ELEMENTS) {
      refuse(`Das Bild hat mehr als ${MAX_ELEMENTS} Elemente.`);
    }

    const node: Node = {
      name,
      id: tag.attributes.id?.value ?? null,
      classes: new Set(tag.attributes.class?.value.split(/\s+/)),
      children: [],
      refs: [],
      css: "",
    };
    for (const attribute of Object.values(tag.attributes)) {
      node.refs.push(...checkAttribute(name, attribute));
    }
    if (name === "svg") {
      const box = tag.attributes.viewBox?.value.trim().split(/[\s,]+/).join(" ");
      if (box !== "0 0 320 240") refuse('Das Bild braucht viewBox="0 0 320 240".');
      root = node;
    }
    stack[stack.length - 1]?.children.push(node);
    stack.push(node);
    all.push(node);
  });
  parser.on("text", (text) => {
    const parent = stack[stack.length - 1];
    if (parent?.name === "style") parent.css += text;
  });
  parser.on("closetag", () => void stack.pop());

  parser.write(svg).close();
  if (!root) refuse("Die Datei ist kein SVG.");

  // Sheet by sheet: a browser never joins two <style> elements either.
  const styleRefs = all
    .filter((n) => n.name === "style")
    .flatMap((n) => checkStylesheet(n.css));
  checkReferences(root, all, styleRefs);
}

function checkAttribute(
  element: string,
  attribute: { name: string; prefix: string; uri: string; value: string }
): string[] {
  const { name, prefix, uri, value } = attribute;
  if (name === "xmlns") return []; // the element's own namespace is checked
  if (name === "xmlns:xlink") {
    if (value !== XLINK_NS) refuse("xmlns:xlink zeigt auf den falschen Namensraum.");
    return [];
  }
  if (prefix === "xmlns") {
    refuse(
      `Der Namensraum ${quote(name)} ist nicht erlaubt. Tipp: als «einfaches SVG» exportieren.`
    );
  }
  if (name === "xml:space") return [];
  if (name === "href" || (name === "xlink:href" && uri === XLINK_NS)) {
    if (!["use", "linearGradient", "radialGradient"].includes(element)) {
      refuse(`${quote(name)} ist bei <${element}> nicht erlaubt.`);
    }
    const local = /^#([A-Za-z_][\w.:-]*)$/.exec(value);
    if (!local) {
      refuse(`${quote(name)} darf nur auf ein Element im Bild zeigen (#…), nicht auf ${quote(value)}.`);
    }
    return [local[1]];
  }
  if (element === "style") {
    if (name === "type" && value === "text/css") return [];
    if (name !== "id") refuse(`Das Attribut ${quote(name)} ist bei <style> nicht erlaubt.`);
  }
  if (!ATTRIBUTES.has(name)) {
    refuse(`Das Attribut ${quote(name)} ist nicht erlaubt (bei <${element}>).`);
  }
  if (PLAIN_TEXT.has(name)) return [];
  if (name === "style") {
    const css = normalizeCss(value);
    if (/[{}@]/.test(css)) refuse("CSS nicht lesbar in einem style-Attribut.");
    return checkDeclarations(css, false);
  }
  return checkValue(name, value);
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
