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
import { MAX_SVG_BYTES, SVG_NS, validateGreetingSvg, xmlError } from "./svg_validate";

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

/**
 * An attribute of a tag known to be well-formed. Takes one space along, not
 * all of them: `\s+` would try every start in a tag full of spaces.
 */
const ATTRIBUTE = /\s([^\s=<>"'/]+)\s*=\s*(?:"[^"]*"|'[^']*')/g;

class Refused extends Error {}

function withoutEditorNotes(svg: string): string {
  const parser = new SaxesParser({ xmlns: true });
  const cuts: { from: number; to: number }[] = [];
  let depth = 0;
  /** Depth and start of the element that is being cut out. */
  let cutting: { depth: number; from: number } | null = null;

  // Here and not only in the validator: it would stumble over the notes first.
  parser.on("error", () => {
    throw new Refused(xmlError(parser.line));
  });
  parser.on("doctype", () => {
    throw new Refused("Eine DOCTYPE-Zeile ist nicht erlaubt.");
  });
  parser.on("opentag", (tag) => {
    depth++;
    const note =
      EDITOR_NAMESPACES.has(tag.uri) || (tag.uri === SVG_NS && NOTES.has(tag.name));
    if (tag.uri === SVG_NS && tag.prefix !== "") {
      throw new Refused(`Das Element «<${tag.name.slice(0, 40)}>» ist nicht erlaubt.`);
    }
    if (cutting) {
      // It would be gone either way, but nobody puts a script there by accident.
      if (!note) throw new Refused(`«<${tag.name.slice(0, 40)}>» ist hier nicht erlaubt.`);
      return;
    }
    // No `<` can stand inside a well-formed tag.
    const from = svg.lastIndexOf("<", parser.position - 1);
    if (note) {
      cutting = { depth, from };
      return;
    }
    for (const match of svg.slice(from, parser.position).matchAll(ATTRIBUTE)) {
      const attribute = tag.attributes[match[1]];
      if (!attribute) continue;
      const { prefix, uri, value } = attribute;
      const declaration =
        prefix === "xmlns" &&
        // Inkscape declares svg: without using it.
        (EDITOR_NAMESPACES.has(value) || (match[1] === "xmlns:svg" && value === SVG_NS));
      if (declaration || EDITOR_NAMESPACES.has(uri) || match[1] === "data-name") {
        cuts.push({ from: from + match.index, to: from + match.index + match[0].length });
      }
    }
  });
  parser.on("closetag", () => {
    if (cutting?.depth === depth) {
      cuts.push({ from: cutting.from, to: parser.position });
      cutting = null;
    }
    depth--;
  });
  parser.on("comment", (text) => {
    // One with markup in it is a trick, and the validator says so.
    if (cutting || /[<>]/.test(text)) return;
    // saxes reports it one character before its end.
    const from = svg.lastIndexOf("<!--", parser.position);
    cuts.push({ from, to: svg.indexOf("-->", from + 4) + 3 });
  });
  parser.write(svg).close();

  let clean = "";
  let at = 0;
  for (const { from, to } of cuts) {
    clean += svg.slice(at, from);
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
