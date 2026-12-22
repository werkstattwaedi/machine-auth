// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Cuts out of an uploaded picture what a drawing program noted for itself:
 * file paths with a user name in them, the author, layer names, comments.
 * None of it is drawn, and all of it would reach the public kiosk.
 *
 * Nothing here has to be right for safety: the result goes through the
 * validator like any other file, and only the result is stored.
 */

import { SaxesParser } from "saxes";
import { 
  MAX_SVG_BYTES,
  normalizeCss,
  Refused,
  refuse,
  SVG_NS,
  validateGreetingSvg,
  xmlError,
} from "./svg_validate";

export type CleanedSvg = { ok: true; svg: string } | { ok: false; message: string };

const EDITOR_NAMESPACES = new Set([
  "http://www.inkscape.org/namespaces/inkscape",
  "http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd",
  "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  "http://creativecommons.org/ns#",
  "http://purl.org/dc/elements/1.1/",
  "http://www.serif.com/", // Affinity Designer
]);

const NOTES = new Set(["title", "desc", "metadata"]);
/** Layer names of Illustrator, and a description for screen readers. */
const NOTE_ATTRIBUTES = new Set(["data-name", "aria-label"]);

/**
 * An attribute of a tag known to be well-formed. Takes one space along, not
 * all of them: `\s+` would try every start in a tag full of spaces.
 */
const ATTRIBUTE = /\s([^\s=<>"'/]+)\s*=\s*(?:"[^"]*"|'[^']*')/g;

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const encode = (text: string) => text.replace(/[&<>"]/g, (char) => ENTITIES[char]);

/** The same CSS with a space for each comment, or null if it has none. */
const withoutComments = (css: string) => (css.includes("/*") ? encode(normalizeCss(css)) : null);

function withoutEditorNotes(svg: string): string {
  const parser = new SaxesParser({ xmlns: true });
  let cuts: { from: number; to: number; instead?: string }[] = [];
  let depth = 0;
  /** Depth and start of the element that is being cut out. */
  let cutting: { depth: number; from: number } | null = null;
  /** The stylesheet being read: where it starts, and its text, decoded. */
  let sheet: { depth: number; from: number; css: string } | null = null;

  // Here and not only in the validator: it would stumble over the notes first.
  parser.on("error", () => {
    refuse(xmlError(parser.line));
  });
  parser.on("doctype", () => refuse("Eine DOCTYPE-Zeile ist nicht erlaubt."));
  parser.on("opentag", (tag) => {
    depth++;
    const note =
      EDITOR_NAMESPACES.has(tag.uri) || (tag.uri === SVG_NS && NOTES.has(tag.name));
    if (tag.uri === SVG_NS && tag.prefix !== "") {
      refuse(`Das Element «<${tag.name.slice(0, 40)}>» ist nicht erlaubt.`);
    }
    if (cutting) {
      // It would be gone either way, but nobody puts a script there by accident.
      if (!note) refuse(`«<${tag.name.slice(0, 40)}>» ist hier nicht erlaubt.`);
      return;
    }
    // No `<` can stand inside a well-formed tag.
    const from = svg.lastIndexOf("<", parser.position - 1);
    if (note) {
      cutting = { depth, from };
      return;
    }
    if (sheet) refuse("In <style> darf nur CSS stehen.");
    if (tag.uri === SVG_NS && tag.name === "style" && !tag.isSelfClosing) {
      sheet = { depth, from: parser.position, css: "" };
    }
    for (const match of svg.slice(from, parser.position).matchAll(ATTRIBUTE)) {
      const attribute = tag.attributes[match[1]];
      if (!attribute) continue;
      const { prefix, uri, value } = attribute;
      const declaration =
        prefix === "xmlns" &&
        // Inkscape declares svg: without using it.
        (EDITOR_NAMESPACES.has(value) || (match[1] === "xmlns:svg" && value === SVG_NS));
      const start = from + match.index;
      const cut = { from: start, to: start + match[0].length };
      if (declaration || EDITOR_NAMESPACES.has(uri) || NOTE_ATTRIBUTES.has(match[1])) {
        cuts.push(cut);
      } else if (match[1] === "style") {
        const css = withoutComments(value);
        if (css !== null) cuts.push({ ...cut, instead: ` style="${css}"` });
      }
    }
  });
  parser.on("closetag", () => {
    if (cutting?.depth === depth) {
      cuts.push({ from: cutting.from, to: parser.position });
      cutting = null;
    }
    if (sheet?.depth === depth) {
      const { from, css } = sheet;
      const instead = withoutComments(css);
      if (instead !== null) {
        // `css` is already without what was cut in between.
        cuts = cuts.filter((cut) => cut.from < from);
        cuts.push({ from, to: svg.lastIndexOf("</", parser.position - 1), instead });
      }
      sheet = null;
    }
    depth--;
  });
  parser.on("text", (text) => {
    if (sheet && !cutting) sheet.css += text;
  });
  // Neither may vanish from a stylesheet unseen.
  parser.on("cdata", () => {
    if (!cutting) refuse("Ein CDATA-Abschnitt ist nicht erlaubt.");
  });
  parser.on("processinginstruction", ({ target }) => {
    if (!cutting) refuse(`Die Anweisung «<?${target.slice(0, 40)}?>» ist nicht erlaubt.`);
  });
  parser.on("comment", (text) => {
    if (cutting) return;
    // An HTML parser ends `<!-->` early and would read the rest as markup.
    if (/[<>]/.test(text)) refuse("Ein Kommentar darf kein «<» oder «>» enthalten.");
    // saxes reports it one character before its end.
    const from = svg.lastIndexOf("<!--", parser.position);
    cuts.push({ from, to: svg.indexOf("-->", from + 4) + 3 });
  });
  parser.write(svg).close();

  let clean = "";
  let at = 0;
  for (const { from, to, instead = "" } of cuts) {
    clean += svg.slice(at, from) + instead;
    at = to;
  }
  return clean + svg.slice(at);
}

/** The picture as it may be stored, or the reason (German) why it may not. */
export function cleanGreetingSvg(svg: string): CleanedSvg {
  let clean = svg;
  if (Buffer.byteLength(svg, "utf8") <= MAX_SVG_BYTES) {
    try {
      clean = withoutEditorNotes(svg);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      return { ok: false, message: e.message };
    }
  }
  const checked = validateGreetingSvg(clean);
  return checked.ok ? { ok: true, svg: clean } : checked;
}
