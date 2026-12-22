// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { cleanGreetingSvg } from "./svg_clean";
import { validateGreetingSvg } from "./svg_validate";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const INKSCAPE =
  'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"';
const RDF =
  'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cc="http://creativecommons.org/ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"';
const wrap = (body: string, attrs = "") =>
  `<svg ${NS} viewBox="0 0 320 240"${attrs && ` ${attrs}`}>${body}</svg>`;

function cleaned(svg: string): string {
  const result = cleanGreetingSvg(svg);
  if (!result.ok) throw new Error(result.message);
  // Without the leftover spaces, which mean nothing inside a tag.
  return result.svg.replace(/[ \n]+(?=[\s>]|\/>)/g, "");
}

function refusal(svg: string): string {
  const result = cleanGreetingSvg(svg);
  return result.ok ? "(accepted)" : result.message;
}

describe("cleanGreetingSvg", () => {
  it("leaves a plain picture as it is", () => {
    const svg = `<?xml version="1.0"?>\r\n${wrap('<g  id="a" ><text>ä &lt; 🪚</text></g >\r\n')}\n`;
    expect(cleanGreetingSvg(svg)).to.deep.equal({ ok: true, svg });
  });

  it("cuts out paths, names and settings of Inkscape", () => {
    const result = cleaned(`<?xml version="1.0"?>
<!-- Created by secret -->
<svg width="84.67mm" height="63.5mm" viewBox="0 0 320 240" id="svg1" inkscape:version="1.3"
  sodipodi:docname="secret.svg" inkscape:export-filename='/home/secret/a > b.png' ${INKSCAPE} ${NS}
  xmlns:svg="http://www.w3.org/2000/svg" ${RDF}><title id="t">secret</title>
<sodipodi:namedview id="n" pagecolor="#ffffff"><inkscape:grid type="secret"/></sodipodi:namedview>
<metadata><rdf:RDF><cc:Work rdf:about=""><dc:creator><cc:Agent><dc:title>secret</dc:title></cc:Agent></dc:creator></cc:Work></rdf:RDF></metadata>
<g inkscape:label="secret" id="layer1"><path sodipodi:nodetypes="secret" d="M0 0H9"/></g></svg>`);
    expect(result).to.not.match(/secret|inkscape|sodipodi|rdf|metadata|title|xmlns:/);
    expect(result).to.contain('<g id="layer1"><path d="M0 0H9"/></g></svg>');
    expect(result).to.contain('height="63.5mm" viewBox="0 0 320 240" id="svg1"');
  });

  it("cuts out the names of Affinity and Illustrator", () => {
    expect(
      cleaned(wrap('<g id="a" serif:id="secret"/><g data-name="secret"/>', 'xmlns:serif="http://www.serif.com/"'))
    ).to.equal(wrap('<g id="a"/><g/>'));
  });

  it("goes by the namespace, not by the prefix", () => {
    expect(
      cleaned(wrap('<g i:label="secret"/>', 'xmlns:i="http://www.inkscape.org/namespaces/inkscape"'))
    ).to.equal(wrap("<g/>"));
  });

  it("cuts at the right place after a BOM, line ends and characters outside the BMP", () => {
    expect(
      cleaned(
        `\uFEFF<!-- 🪚 -->\r\n${wrap("\r\n<desc>🪚\r\n</desc><text>🪚 ä &amp;\r\n</text><title/><g/><!-- ä --><desc>a</desc>")}\r`
      )
    ).to.equal(`\uFEFF\r\n${wrap("\r\n<text>🪚 ä &amp;\r\n</text><g/>")}\r`);
  });

  it("does not take text for attributes", () => {
    const text = ' inkscape:label="kept"';
    expect(cleaned(wrap(`<text${text}>${text}</text>`, INKSCAPE))).to.equal(
      wrap(`<text>${text}</text>`)
    );
  });

  it("leaves no notes for <use> to repeat by the million", () => {
    const uses = (id: string, n: number) => `<use href="#${id}"/>`.repeat(n);
    const bomb = (note: string) =>
      wrap(
        `<style>${note}{animation:k 1s infinite}@keyframes k{to{opacity:0}}</style>` +
          `<g id="a">${`<${note}/>`.repeat(1900)}</g>` +
          `<g id="b">${uses("a", 43)}</g>${uses("b", 43)}`
      );
    for (const note of ["title", "desc", "metadata"]) {
      expect(validateGreetingSvg(bomb(note)).ok).to.equal(false);
      expect(cleaned(bomb(note))).to.not.contain(`<${note}`);
    }
    expect(refusal(bomb("style").replace("<style>style{", "<style>.x{"))).to.match(/aufwendig|viel/);
  });

  it("is quick with a tag full of spaces", function () {
    this.timeout(1000);
    expect(refusal(wrap(`<g${" ".repeat(90_000)}/>`))).to.equal("(accepted)");
  });

  describe("still refuses", () => {
    const cases: Record<string, [svg: string, reason: RegExp]> = {
      "a script": [wrap("<script/>"), /<script>/],
      "a script in the metadata": [wrap("<metadata><script/></metadata>"), /<script>/],
      "a script inside RDF": [wrap("<metadata><rdf:RDF><script/></rdf:RDF></metadata>", RDF), /<script>/],
      "a drawing in the metadata": [wrap("<metadata><g/></metadata>"), /<g>/],
      "markup in a title": [wrap("<title><style>x</style></title>"), /<style>/],
      "XHTML in the metadata": [
        wrap('<metadata><title xmlns="http://www.w3.org/1999/xhtml"/></metadata>'),
        /<title>/,
      ],
      "a script by the svg prefix": [
        wrap("<svg:script/>", 'xmlns:svg="http://www.w3.org/2000/svg"'),
        /svg/,
      ],
      "a known prefix for another namespace": [
        wrap("", 'xmlns:inkscape="http://www.w3.org/1999/xlink"'),
        /xmlns:inkscape/,
      ],
      "markup in a comment": [wrap("<!--><img src=x onerror=alert(1)>-->"), /Kommentar/],
      "an event attribute next to a cut": [wrap('<g inkscape:label="x" onload="x"/>', INKSCAPE), /onload/],
      "a DOCTYPE": [`<!DOCTYPE svg>${wrap("<title/>")}`, /DOCTYPE/],
      "broken XML": [wrap("<title>"), /XML-Fehler/],
      "too large a file, even if most would be cut": [wrap(`<desc>${"x".repeat(200_000)}</desc>`), /100 KB/],
    };
    for (const [name, [svg, reason]] of Object.entries(cases)) {
      it(name, () => expect(refusal(svg)).to.match(reason));
    }
  });
});
