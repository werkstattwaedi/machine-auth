// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { expect } from "chai";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_SVG_BYTES, validateGreetingSvg } from "./svg_validate";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';
const wrap = (body: string, attrs = "") =>
  `<svg ${NS} viewBox="0 0 320 240"${attrs && ` ${attrs}`}>${body}</svg>`;
const css = (rules: string, body = '<rect class="a" width="9" height="9"/>') =>
  wrap(`<style>${rules}</style>${body}`);
const GRADIENT = '<defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs>';

function refusal(svg: string): string {
  const result = validateGreetingSvg(svg);
  return result.ok ? "(accepted)" : result.message;
}

function expectAll(cases: Record<string, [svg: string, reason: RegExp]>): void {
  for (const [name, [svg, reason]] of Object.entries(cases)) {
    it(name, () => expect(refusal(svg)).to.match(reason));
  }
}

function expectAccepted(cases: Record<string, string>): void {
  for (const [name, svg] of Object.entries(cases)) {
    it(name, () => expect(validateGreetingSvg(svg)).to.deep.equal({ ok: true }));
  }
}

describe("validateGreetingSvg", () => {
  describe("accepts", () => {
    expectAccepted({
      "a plain picture": wrap('<rect x="1" y="2" width="30" height="40" fill="#1d1d1b"/>'),
      "an XML declaration, comments and a BOM": `\uFEFF<?xml version="1.0" encoding="UTF-8"?><!-- Generator: Tool 1.0 -->${wrap("<g/>")}`,
      "a viewBox with commas, and a size": wrap("", 'width="320" height="240"').replace("0 0 320 240", "0,0, 320 240"),
      "CSS animation with variables and comments": css(
        `/* move (v2) */ .a { --d: 4px; animation: m 1s cubic-bezier(.4,0,.6,1) both; transform-box: fill-box }
         @keyframes m { 0%, 50% { transform: translate(var(--d), 0) } to { opacity: 1 } }`
      ),
      "local references, quoted or not": wrap(
        `${GRADIENT}<clipPath id="c"><rect id="r" width="9" height="9"/></clipPath>
         <g clip-path="url(#c)"><rect fill="url('#g')" width="9" height="9"/><use href="#r"/><use xlink:href="#r"/></g>`,
        XLINK
      ),
      "a gradient set from a class": css(".a{fill:url(#g)}", `${GRADIENT}<rect class="a" width="9" height="9"/>`),
      "fonts by name": css(".a{font-family:'Open Sans',\"Georgia\",serif}"),
      "text with a placeholder and escaped characters": wrap('<text x="1" y="2">{n} &lt;3 &amp; &#228;</text>'),
      "a hex colour that looks like a big number": wrap('<g fill="#999999" stroke="#100000"/>'),
      "movement along a path": css(".a{offset-path:path('M244 76Q170 76 84 140');offset-rotate:0deg}"),
    });
  });

  const INKSCAPE =
    'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"';
  const RDF =
    'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cc="http://creativecommons.org/ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"';

  describe("accepts what drawing programs leave behind", () => {
    expectAccepted({
      "Illustrator": `<?xml version="1.0" encoding="utf-8"?>
        <!-- Generator: Adobe Illustrator 27.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->
        <svg version="1.1" baseProfile="tiny" id="Ebene_1" ${NS} ${XLINK} x="0px" y="0px" viewBox="0 0 320 240"
          style="enable-background:new 0 0 320 240;" xml:space="preserve">
        <style type="text/css"> .st0{fill:#FFDE80;} </style>
        <g id="Ebene_2" data-name="Ebene 2"><rect class="st0" width="9" height="9"/></g></svg>`,
      "enable-background as an attribute": wrap("", 'enable-background="new 0 0 320 240"'),
      "Inkscape": `<svg width="84.67mm" height="63.5mm" viewBox="0 0 320 240" version="1.1" id="svg1"
          inkscape:version="1.3 (0e150ed, 2023-07-21)" sodipodi:docname="bild.svg" ${INKSCAPE} ${NS}
          xmlns:svg="http://www.w3.org/2000/svg" ${RDF}>
        <title id="title1">Hobel</title>
        <sodipodi:namedview id="n" pagecolor="#ffffff" borderopacity="0.25" showgrid="false" inkscape:zoom="0.7"/>
        <metadata id="m"><rdf:RDF><cc:Work rdf:about=""><dc:format>image/svg+xml</dc:format>
          <dc:type rdf:resource="http://purl.org/dc/dcmitype/StillImage"/></cc:Work></rdf:RDF></metadata>
        <g inkscape:label="Ebene 1" inkscape:groupmode="layer" id="layer1">
          <path sodipodi:nodetypes="cc" d="M0 0H9" style="fill:none;marker:none;filter:none;vector-effect:none;mix-blend-mode:normal;isolation:auto;-inkscape-font-specification:'Bitter Bold'"/>
        </g></svg>`,
      "Affinity": wrap('<g id="a" serif:id="Ebene 1"/>', 'xmlns:serif="http://www.serif.com/"'),
      "title and description": wrap("<title>Hobel</title><desc>Created with Sketch.</desc>"),
    });

    expectAll({
      "enable-background with anything else": [wrap('<g style="enable-background:url(//evil.example)"/>'), /url\(\)/],
      "enable-background, attribute with anything else": [wrap('<g enable-background="new x"/>'), /enable-background/],
      "a filter that does something": [wrap('<g style="filter:blur(9px)"/>'), /filter/],
      "a filter from elsewhere": [wrap('<g filter="url(//evil.example/#a)"/>'), /filter/],
      "a blend mode": [css(".a{mix-blend-mode:multiply}"), /mix-blend-mode/],
      "a url in an Inkscape property": [css(".a{-inkscape-x:url(//evil.example)}"), /url\(\)/],
      "a known prefix for another namespace": [wrap("", 'xmlns:inkscape="http://www.w3.org/1999/xlink"'), /xmlns:inkscape/],
      "a script by the svg prefix": [
        wrap("<svg:script>alert(1)</svg:script>", 'xmlns:svg="http://www.w3.org/2000/svg"'),
        /svg:script/,
      ],
      "an attribute by the svg prefix": [
        wrap('<g svg:onload="x"/>', 'xmlns:svg="http://www.w3.org/2000/svg"'),
        /svg:onload/,
      ],
      "an unknown Inkscape element": [wrap("<inkscape:script/>", INKSCAPE), /inkscape:script/],
      "an event attribute on the editor settings": [wrap('<sodipodi:namedview onload="x"/>', INKSCAPE), /onload/],
      "a drawing in the metadata": [wrap("<metadata><g/></metadata>"), /<metadata>/],
      "a script in the metadata": [wrap("<metadata><script/></metadata>"), /<script>/],
      "a script inside RDF": [wrap("<metadata><rdf:RDF><script/></rdf:RDF></metadata>", RDF), /<script>/],
      "a style inside RDF": [wrap("<metadata><rdf:RDF><style/></rdf:RDF></metadata>", RDF), /<rdf:RDF>/],
      "RDF outside the metadata": [wrap("<rdf:RDF/>", RDF), /rdf:RDF/],
      "an event attribute in RDF": [wrap('<metadata><rdf:RDF onclick="x"/></metadata>', RDF), /onclick/],
      "markup in a title": [wrap("<title><style>x</style></title>"), /<title>/],
      "a title in a title": [wrap("<title><title/></title>"), /<title>/],
      "metadata in the XHTML namespace": [
        wrap('<metadata><title xmlns="http://www.w3.org/1999/xhtml"/></metadata>'),
        /<title>/,
      ],
      "too much of it": [wrap("<title/>".repeat(2000)), /2000 Elemente/],
    });
  });

  describe("format and size", () => {
    expectAll({
      "an empty file": ["", /XML-Fehler|kein SVG/],
      "no XML": ["hello", /XML-Fehler/],
      "HTML": ["<!DOCTYPE html><html></html>", /DOCTYPE/],
      "another root element": [`<g ${NS}/>`, /beginnt nicht mit <svg>/],
      "a missing namespace": ['<svg viewBox="0 0 320 240"/>', /xmlns/],
      "another namespace": ['<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 320 240"/>', /xmlns/],
      "another viewBox": [`<svg ${NS} viewBox="0 0 24 24"/>`, /viewBox="0 0 320 240"/],
      "no viewBox": [`<svg ${NS}/>`, /viewBox/],
      "unbalanced elements": [`<svg ${NS} viewBox="0 0 320 240"><g></svg>`, /XML-Fehler/],
      "a second root": [`${wrap("")}<svg/>`, /XML-Fehler/],
      "a duplicate attribute": [wrap('<g id="a" id="b"/>'), /XML-Fehler/],
      "a control character": [wrap("<text>\u0001</text>"), /XML-Fehler/],
      "a lone surrogate": [wrap("<text>\ud800</text>"), /ungültige Zeichen/],
      "another encoding": [`<?xml version="1.0" encoding="UTF-16"?>${wrap("")}`, /UTF-8/],
      "XML 1.1": [`<?xml version="1.1"?>${wrap("")}`, /UTF-8/],
    });

    it("counts bytes, not characters, against the limit", () => {
      const fill = (n: number) => wrap(`<!--${"ä".repeat(n)}-->`);
      const room = Math.floor((MAX_SVG_BYTES - Buffer.byteLength(fill(0))) / 2);
      expect(validateGreetingSvg(fill(room)).ok).to.equal(true);
      expect(refusal(fill(room + 1))).to.match(/100 KB/);
    });
  });

  describe("scripts and foreign content", () => {
    expectAll({
      "script": [wrap("<script>alert(1)</script>"), /<script>/],
      "script in upper case": [wrap("<SCRIPT/>"), /<SCRIPT>/],
      "a prefixed script": [
        wrap("<s:script>alert(1)</s:script>", 'xmlns:s="http://www.w3.org/2000/svg"'),
        /xmlns:s/,
      ],
      "a prefixed root": [`<s:svg xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 320 240"/>`, /s:svg/],
      "an allowed name in the XHTML namespace": [
        wrap('<style xmlns="http://www.w3.org/1999/xhtml">x</style>'),
        /xmlns/,
      ],
      "a prefix declared on an inner element": [
        wrap('<g xmlns:x="http://www.w3.org/1999/xlink" x:href="#a"/>'),
        /xmlns:x/,
      ],
      "xlink bound to something else": [wrap("", 'xmlns:xlink="http://evil.example/"'), /xmlns:xlink/],
      "foreignObject": [wrap("<foreignObject/>"), /foreignObject/],
      "a nested svg": [wrap("<svg/>"), /<svg> im <svg>/],
      "an image": [wrap('<image href="data:image/png;base64,AA"/>'), /<image>/],
      "a link": [wrap('<a href="https://evil.example"/>'), /<a>/],
      "a filter": [wrap('<filter id="f"/>'), /<filter>/],
      "SMIL animate": [wrap('<animate attributeName="x"/>'), /<animate>.*CSS/],
      "SMIL set": [wrap('<set attributeName="href" to="javascript:alert(1)"/>'), /<set>.*CSS/],
      "SMIL animateMotion": [wrap("<animateMotion/>"), /animateMotion.*CSS/],
      "an event attribute": [wrap("", 'onload="alert(1)"'), /onload/],
      "an event attribute in mixed case": [wrap('<g onClick="x"/>'), /onClick/],
      "xml:base": [wrap('<g xml:base="https://evil.example/"/>'), /xml:base/],
      "a stylesheet instruction": [
        `<?xml-stylesheet href="https://evil.example/a.css"?>${wrap("")}`,
        /xml-stylesheet/,
      ],
      "an instruction inside the picture": [wrap("<?php x ?>"), /php/],
      "a DOCTYPE": [`<!DOCTYPE svg SYSTEM "https://evil.example/a.dtd">${wrap("")}`, /DOCTYPE/],
      "an entity bomb": [
        `<!DOCTYPE svg [<!ENTITY a "aa"><!ENTITY b "&a;&a;">]>${wrap("<text>&b;</text>")}`,
        /DOCTYPE/,
      ],
      "an unknown entity": [wrap("<text>&nbsp;</text>"), /XML-Fehler/],
      "CDATA": [wrap("<style><![CDATA[@import 'x';]]></style>"), /CDATA/],
      "markup in a comment (ends early in HTML)": [wrap("<!--><img src=x onerror=alert(1)>-->"), /Kommentar/],
      "elements in style": [wrap("<style><g/></style>"), /nur CSS/],
      "a style of another type": [wrap('<style type="text/x">x</style>'), /type/],
    });
  });

  describe("references to the outside", () => {
    const outside = /url\(\)/;
    expectAll({
      "use from another file": [wrap('<use href="https://evil.example/a.svg#x"/>'), /href/],
      "use of a data URL": [wrap('<use href="data:image/svg+xml,x"/>'), /href/],
      "a javascript link": [wrap('<use href="javascript:alert(1)"/>'), /href/],
      "a javascript link, spelled with character references": [wrap('<use href="&#106;avascript:x"/>'), /href/],
      "xlink:href": [wrap('<use xlink:href="//evil.example/a#x"/>', XLINK), /xlink:href/],
      "href where nothing needs one": [wrap('<rect href="#a"/>'), /href/],
      "href without a target name": [wrap('<use href="#"/>'), /href/],
      "url in an attribute": [wrap('<rect fill="url(https://evil.example/#a)"/>'), outside],
      "url in a style attribute": [wrap('<rect style="fill:url(//evil.example/a)"/>'), outside],
      "url in a stylesheet": [css(".a{fill:url(https://evil.example)}"), outside],
      "URL in upper case": [css(".a{fill:URL(//evil.example)}"), outside],
      "url with spaces and quotes": [css(".a{fill:url( '//evil.example' )}"), outside],
      "url of a file, then a fragment": [css(".a{fill:url('a.svg#g')}"), outside],
      "url around a comment": [css(".a{fill:url(/**/#g)}"), outside],
      "live CSS behind a comment that never opens": [
        css(".a{fill:url(#g/*);fill:url(//evil.example);/*)*/}", GRADIENT),
        outside,
      ],
      "url, letters as character references": [css(".a{fill:&#117;rl(//evil.example)}"), outside],
      "url with a CSS escape": [css(".a{fill:u\\72l(//evil.example)}"), /Backslash/],
      "a CSS escape in an attribute": [wrap('<rect fill="u\\72l(//evil.example)"/>'), /Backslash/],
      "a CSS escape in a style attribute": [wrap('<g style="f\\69ll:red"/>'), /Backslash/],
      "image-set": [css('.a{fill:image-set("a.png" 1x)}'), /image-set/],
      "-webkit-image-set": [css('.a{fill:-webkit-image-set("a.png" 1x)}'), /image-set/],
      "src()": [css('.a{fill:src("a")}'), /src\(\)/],
      "url in a variable": [css(".a{--x:url(#g);fill:var(--x)}", GRADIENT), /CSS-Variablen/],
      "url in keyframes": [css("@keyframes k{to{fill:url(#g)}}", GRADIENT), /@keyframes/],
      "url in a selector": [css("a:is(url(#g)){}"), /Selektor/],
      "a reference to nothing": [wrap('<use href="#nope"/>'), /#nope/],
    });
  });

  describe("stylesheets", () => {
    expectAll({
      "@import": [css("@import 'a.css';"), /@import/],
      "@import, url form": [css("@import url(//evil.example);"), /url\(\)/],
      "@IMPORT after a rule": [css(".a{}@IMPORT 'a';"), /@IMPORT/],
      "@import, letters as character references": [css("&#64;im&#112;ort 'a';"), /@import/],
      "@import behind a comment": [css("/* x */@import 'a';"), /@import/],
      "@font-face": [css("@font-face{font-family:a}"), /@font-face/],
      "@media": [css("@media print{.a{fill:red}}"), /@media/],
      "@charset": [css('@charset "utf-7";'), /@charset/],
      "an unknown property": [css(".a{background:red}"), /background/],
      "filter": [css(".a{filter:blur(9px)}"), /filter/],
      "behavior": [wrap('<g style="behavior:x"/>'), /behavior/],
      "expression()": [css(".a{opacity:expression(alert(1))}"), /expression/],
      "nested rules": [css(".a{.b{fill:red}}"), /Klammern/],
      "an unclosed rule": [css(".a{fill:red"), /Klammern/],
      "a stray bracket": [css(".a{fill:red}}"), /Klammern/],
      "an unclosed comment": [css(".a{fill:red}/*"), /geschlossen/],
      "an unclosed string": [css(".a{font-family:'x}"), /geschlossen/],
      "a rule hidden between strings that look like comments": [
        css(`.a{font-family:"/*";background:red;font-family:"*/"}`),
        /nicht erlaubt/,
      ],
      "braces in a string": [css(`.a{font-family:"}@import"}`), /nicht erlaubt/],
      "an attribute selector": [css("[id^=a]{fill:red}"), /Selektor/],
      "a closing tag in CSS": [css(".a{}&lt;/style>"), /«<»/],
      "a rule in a style attribute": [wrap('<g style="fill:red}g{fill:blue"/>'), /style-Attribut/],
    });
  });

  describe("pictures that stall the browser", () => {
    // Each level draws the one below twice: 2^30 shapes.
    const doubled = (ref: (id: string) => string, box = "g") =>
      wrap(
        `<${box} id="l0"><rect width="9" height="9"/></${box}>` +
          Array.from({ length: 30 }, (_, i) =>
            `<${box} id="l${i + 1}">${ref(`l${i}`)}${ref(`l${i}`)}</${box}>`
          ).join("")
      );
    expectAll({
      "nested use": [doubled((id) => `<use href="#${id}"/>`), /zu aufwendig/],
      "nested masks": [doubled((id) => `<rect mask="url(#${id})"/>`, "mask"), /zu aufwendig/],
      "nested masks from the stylesheet": [
        wrap(
          `<style>${Array.from({ length: 30 }, (_, i) => `.c${i}{mask:url(#l${i})}`).join("")}</style>
           <mask id="l0"><rect/></mask>` +
            Array.from({ length: 30 }, (_, i) =>
              `<mask id="l${i + 1}"><rect class="c${i}"/><rect class="c${i}"/></mask>`
            ).join("")
        ),
        /zu aufwendig/,
      ],
      "a use of itself": [wrap('<g id="a"><use href="#a"/></g>'), /im Kreis/],
      "gradients in a circle": [
        wrap('<linearGradient id="a" href="#b"/><linearGradient id="b" href="#a"/>'),
        /im Kreis/,
      ],
      "a mask on everything, its own content too": [
        css("g:not(.b){mask:url(#m)}", '<mask id="m"><g class="x"/></mask>'),
        /im Kreis/,
      ],
      "an id used twice": [wrap('<g id="a"/><g id="a"/>'), /mehrmals/],
      "too many elements": [wrap("<g/>".repeat(2000)), /2000 Elemente/],
      "deep nesting": [wrap("<g>".repeat(40) + "</g>".repeat(40)), /verschachtelt/],
      "variables made of variables": [css(".a{--a:1;--b:var(--a) var(--a)}"), /--b/],
      "huge numbers": [wrap('<path d="M0 0H1e9"/>'), /zu gross/],
      "tiny dashes": [wrap('<path d="M0 0H9" stroke-dasharray=".00001"/>'), /zu aufwendig/],
      "tiny dashes behind a variable": [css(".a{--d:.0001;stroke-dasharray:var(--d)}"), /nur Zahlen/],
      "a huge pathLength": [
        wrap(`<path id="a" d="M0 0H9" pathLength="99999" stroke-dasharray="1"/>${'<use href="#a"/>'.repeat(9)}`),
        /zu aufwendig/,
      ],
      "fine dashes, repeated": [
        wrap(`<path id="a" d="M0 0H300V200H0V0" stroke-dasharray=".1"/>${'<use href="#a"/>'.repeat(100)}`),
        /zu aufwendig/,
      ],
      "fine dashes that a repeated path inherits": [
        wrap(
          `<path id="a" class="x" d="M0 0H300V200H0V0"/><g style="stroke-dasharray:.1">${'<use href="#a"/>'.repeat(100)}</g>`
        ),
        /zu aufwendig/,
      ],
      "fine dashes from a class": [
        css(".a{stroke-dasharray:0,0,0,.1}", '<g class="a"><path d="M0 0H9000V9000"/></g>'),
        /zu aufwendig/,
      ],
      "dashes along mirrored curves": [
        wrap(`<path d="M0 0Q9999 9999 0 0${"T0 0".repeat(500)}" stroke-dasharray="1"/>`),
        /zu aufwendig/,
      ],
      "dashes of nothing": [wrap('<path stroke-dasharray="0 0"/>'), /alle null/],
      "dashes in keyframes": [css("@keyframes k{to{stroke-dasharray:1}}"), /keyframes/],
      "a long path, repeated": [
        wrap(`<path id="a" d="M0 0${"L9 9".repeat(6000)}"/>${'<use href="#a"/>'.repeat(1900)}`),
        /zu aufwendig/,
      ],
      "a long path from the stylesheet": [css(".a{d:path('M0 0')}"), /«d»/],
      "a long value in the stylesheet": [css(`.a{offset-path:path("${"M0 0".repeat(200)}")}`), /zu lang/],
      "many animations at once": [css(`.a{animation:${"k 1s,".repeat(9)}k 1s}`), /höchstens 4/],
      "a gradient of many colours": [
        wrap(`<linearGradient id="g">${"<stop/>".repeat(40)}</linearGradient>`),
        /32 Farben/,
      ],
      "a mask on every level by inherit": [
        wrap(
          `<mask id="m"><rect/></mask><g mask="url(#m)">${'<g mask="inherit">'.repeat(10)}<rect/>${"</g>".repeat(11)}`
        ),
        /«mask»/,
      ],
    });

    for (const property of ["mask", "clip-path"]) {
      for (const value of ["inherit", "INHERIT", "unset", "revert", "revert-layer", "var(--q)", "var(--q,inherit)", "url(#m) var(--q)"]) {
        it(`${property}: ${value}`, () => {
          const mask = '<clipPath id="m"><rect/></clipPath><g class="a"/>';
          for (const svg of [
            wrap(`${mask}<g ${property}="${value}"/>`),
            wrap(`${mask}<g style="--q:inherit;${property}:${value}"/>`),
            css(`.a{${property.toUpperCase()}:${value}}`, mask),
            css(`.a{${property}/**/:/**/${value} !important}`, mask),
            css(`@keyframes k{to{${property}:${value}}}`, mask),
          ]) {
            expect(refusal(svg), svg).to.match(/«(mask|clip-path)» darf nur/);
          }
        });
      }
    }

    it("accepts dashes as pictures use them", () => {
      const lines = '<path class="a" pathLength="1" d="M0 0L300 200"/>'.repeat(50);
      expect(refusal(css(".a{stroke-dasharray:1 1.2}", lines))).to.equal("(accepted)");
      expect(
        refusal(wrap('<path d="M10 200H300V20S40 9 20 200" stroke-dasharray="4 3"/>'.repeat(9)))
      ).to.equal("(accepted)");
    });

    it("stays fast on input made to backtrack", function () {
      this.timeout(5000);
      const n = 90_000;
      const inputs = [
        css("a".repeat(n)),
        css("/*".repeat(n / 2)),
        css(`${".a".repeat(n / 6)}{${"fill:url(#g);".repeat(n / 26)}}`, GRADIENT),
        css(`${".a,".repeat(n / 6)}.a{${"fill:url(#g);".repeat(n / 26)}}`, GRADIENT),
        css(".a{}".repeat(n / 4)),
        css("@keyframes k{to{}}".repeat(n / 20)),
        wrap(`<path d="${"1".repeat(n)}"/>`),
        wrap(`<g fill="${"a".repeat(n)}"/>`),
        wrap(`<g fill="${"(".repeat(n)}"/>`),
        wrap(`<text>${"&#97;".repeat(n / 5)}</text>`),
      ];
      for (const svg of inputs) {
        const start = Date.now();
        validateGreetingSvg(svg);
        expect(Date.now() - start, svg.slice(60, 120)).to.be.below(1000);
      }
    });
  });

  it("keeps the message short and on one line", () => {
    const message = refusal(wrap(`<g ${"x".repeat(5000)}="1"/>`));
    expect(message.length).to.be.below(150);
    expect(refusal(css(`.a{fill:red;${"\n".repeat(50)}zz}`))).to.not.include("\n");
  });

  it("accepts every seeded picture", () => {
    // Compiled to functions/lib/src/greetings/.
    const dir = join(__dirname, "../../../../scripts/seed-data/greetings/illustrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".svg"));
    expect(files).to.have.length(28);
    for (const file of files) {
      const result = validateGreetingSvg(readFileSync(join(dir, file), "utf8"));
      expect(result, file).to.deep.equal({ ok: true });
    }
  });
});
