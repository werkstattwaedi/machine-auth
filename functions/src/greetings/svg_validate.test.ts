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

  describe("accepts what drawing programs leave behind", () => {
    expectAccepted({
      "Illustrator": `<?xml version="1.0" encoding="utf-8"?>
        <!-- Generator: Adobe Illustrator 27.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->
        <svg version="1.1" baseProfile="tiny" id="Ebene_1" ${NS} ${XLINK} x="0px" y="0px" viewBox="0 0 320 240"
          style="enable-background:new 0 0 320 240;" xml:space="preserve">
        <style type="text/css"> .st0{fill:#FFDE80;} </style>
        <g id="Ebene_2"><rect class="st0" width="9" height="9"/></g></svg>`,
      "enable-background as an attribute": wrap("", 'enable-background="new 0 0 320 240"'),
      "properties of Inkscape, and effects switched off": wrap(
        `<path d="M0 0H9" style="fill:none;marker:none;filter:none;vector-effect:none;mix-blend-mode:normal;isolation:auto;-inkscape-font-specification:'Bitter Bold';-inkscape-stroke:none"/>`
      ),
      "a size in millimetres": wrap("", 'width="84.666667mm" height="63.5mm"'),
    });

    expectAll({
      "enable-background with anything else": [wrap('<g style="enable-background:url(//evil.example)"/>'), /url\(\)/],
      "enable-background, attribute with anything else": [wrap('<g enable-background="new x"/>'), /enable-background/],
      "a filter that does something": [wrap('<g style="filter:blur(9px)"/>'), /filter/],
      "a filter from elsewhere": [wrap('<g filter="url(//evil.example/#a)"/>'), /filter/],
      "a blend mode": [css(".a{mix-blend-mode:multiply}"), /mix-blend-mode/],
      "a url in an Inkscape property": [css(".a{-inkscape-stroke:url(//evil.example)}"), /url\(\)/],
      "an unknown Inkscape property": [css(".a{-inkscape-x:none}"), /-inkscape-x/],
      "a long Inkscape property": [css(`.a{-inkscape-stroke:${"a ".repeat(400)}}`), /-inkscape-stroke/],
      "enable-background with odd numbers": [wrap('<g enable-background="new 0 0 1.2.3 9"/>'), /enable-background/],
      "an odd size": [wrap("", 'width="1.2.3mm"'), /width/],
      "a huge size": [wrap("", 'height="99999in"'), /height/],
      // Notes are cut out before (svg_clean.ts); a <use> would repeat them.
      "a title": [wrap("<title/>"), /<title>/],
      "metadata": [wrap("<metadata/>"), /<metadata>/],
      "an editor's namespace": [
        wrap("", 'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"'),
        /xmlns:inkscape/,
      ],
    });
  });

  describe("brackets that hide where a rule ends", () => {
    const brackets = /Klammern/;
    // For a browser one rule for .c1; split at braces, it looks like two.
    const nested = (n: number) => `.c${n}{stroke:not(x),rect,z:is(;}.q){mask:url(#l${n - 1})}`;
    const masks = [...Array(16).keys()]
      .map((n) => `<mask id="l${n}" class="c${n}"><rect width="320" height="240"/></mask>`)
      .join("");
    const rules = [...Array(16).keys()].map((n) => nested(n + 1));
    expectAll({
      "in one stylesheet": [css(rules.join(""), masks), brackets],
      "in a stylesheet each": [wrap(rules.map((r) => `<style>${r}</style>`).join("") + masks), brackets],
      "in a selector": [css(".a:is(.b{fill:red}"), brackets],
      "in keyframes": [css("@keyframes m{to{opacity:max(1;}}"), brackets],
      "in a style attribute": [wrap('<g style="opacity:max(1;fill:red)"/>'), brackets],
      "in an Inkscape property": [css(".a{-inkscape-stroke:var(;}"), brackets],
      "closed before opened": [css(".a{opacity:1)}.b{opacity:(1}"), brackets],
      "square, in a value": [css(".a{--x:[;fill:red}"), brackets],
      "square, in a selector": [css(".a[id]{fill:red}"), brackets],
      "a space in the selector that is none in CSS": [css(".a\u00a0.b{fill:red}"), /Selektor/],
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
      "an attribute selector": [css("[id^=a]{fill:red}"), /Klammern/],
      "a closing tag in CSS": [css(".a{}&lt;/style>"), /«<»/],
      "a rule in a style attribute": [wrap('<g style="fill:red}g{fill:blue"/>'), /style-Attribut/],
    });
  });

  describe("selectors", () => {
    expectAccepted({
      "what drawings use": css(
        `*{fill:red} svg , g.a #b{fill:red} .a>.b .c{fill:red} .ga .tw:nth-child( 2n + 1 ){fill:red}
         .a:nth-of-type(odd),.a:first-child,.a:last-of-type,:root{fill:red}`
      ),
    });
    const refused = [
      ":is(.z+*~*)~*", ":is(.a)", ":where(.a)", ".a:not(.b)", ".a:has(.b)", ".a~.b", ".a + .b",
      ":nth-child(1 of .a)", ":nth-last-child(1)", ":hover", "::before", ".a>>.b", "> .a", ".a >",
      ".a,,.b", ".a,", "", "svg|g", ".1", "* * * * * *",
    ];
    for (const selector of refused) {
      it(`refuses «${selector}»`, () =>
        expect(refusal(css(`${selector}{fill:red}`))).to.match(/Selektor/));
    }
    it("counts them over all stylesheets", () => {
      const sheets = (n: number) => wrap(`<style>${Array(100).fill("*>*").join(",")}{fill:red}</style>`.repeat(n));
      expect(refusal(sheets(10))).to.equal("(accepted)");
      expect(refusal(sheets(11))).to.match(/1000 Selektoren/);
    });
  });

  describe("numbers the count of the work relies on", () => {
    const dashed = (attrs: string, element = "path") =>
      wrap(`<${element} d="M0 0H9" stroke-dasharray=".01" ${attrs}/>`);
    const number = /nur einfache Zahlen/;
    expectAll({
      ...Object.fromEntries(
        ["-1", "0", "0.0", "1e3", "1px", "+1", " 1", "", "NaN", `0.${"0".repeat(50)}1`].map(
          (value): [string, [string, RegExp]] => [
            `pathLength="${value}"`,
            [dashed(`pathLength="${value}"`), number],
          ]
        )
      ),
      ...Object.fromEntries(
        ["g", "text", "tspan", "use"].map((element): [string, [string, RegExp]] => [
          `pathLength on <${element}>`,
          [wrap(`<${element} pathLength="1"/>`), /pathLength/],
        ])
      ),
      "a path with something else in it": [wrap('<path d="M0 0H9 url(#g)"/>'), number],
      "coordinates in millimetres": [wrap('<rect width="9mm"/>'), number],
      "coordinates calculated": [wrap('<rect width="calc(9px)"/>'), number],
      "negative dashes": [wrap('<path stroke-dasharray="-1 2"/>'), number],
      "dashes in other units": [css(".a{stroke-dasharray:1em}"), number],
      "a path that closes without numbers": [
        wrap(`<path stroke-dasharray="1" d="M9999 0${"H0z".repeat(1000)}"/>`),
        /zu aufwendig/,
      ],
      ...Object.fromEntries(
        ["larger", "smaller", "xx-large", "2em", "50%", "9pt", "1e3px", "var(--a)", "inherit"].map(
          (size): [string, [string, RegExp]] => [
            `font-size:${size}`,
            [css(`.a{font-size:${size}}`), number],
          ]
        )
      ),
      "font with a relative size": [css(".a{font:bold larger serif}"), number],
      "font by the system": [css(".a{font:caption}"), number],
    });
    expectAccepted({
      "plain ones": wrap(
        `<path pathLength="1" stroke-dasharray="1 1.2" d="M.5.5a1 1 0 01-1e1 2z"/>
         <path pathLength="12.5" stroke-dasharray="7px, 5px"/><text x="1 2,3" y="50%" font-size="33">a</text>
         <polyline points="1,2 3-4 "/><text style="font:italic 700 12px/1.2 'Open Sans',serif;font-size:12.5px;stroke-dasharray:none"/>`
      ),
    });
    it("is quick with long values", function () {
      this.timeout(1000);
      const long = [" ".repeat(90_000), "1".repeat(90_000), "1 ".repeat(45_000)];
      for (const value of long) {
        refusal(wrap(`<text x="1${value}!"/>`));
        refusal(wrap(`<g stroke-dasharray="1${value}!"/>`));
        refusal(wrap(`<g font-size="1${value}!"/>`));
        refusal(css(`.a${value}!{fill:red}`));
        refusal(css(`.a:nth-child(${value}!){fill:red}`));
      }
    });
  });

  describe("variables", () => {
    const times = (n: number) => css(`*{--a:rotate(1deg);transform:${"var(--a)".repeat(n)}}`);
    expectAccepted({ "eight in one value": times(8) });
    expectAll({
      "nine in one value": [times(9), /höchstens 8/],
      "nine in an attribute": [wrap(`<g transform="${"VAR(--a)".repeat(9)}"/>`), /höchstens 8/],
      "a variable in a variable": [css("*{--a:1px;--b:var(--a)var(--a)}"), /andere Variable/],
    });
  });

  describe("attributes that change nothing", () => {
    expectAccepted({
      "with their real values": wrap(
        "",
        'version="1.1" role="img" focusable="false" aria-hidden="true" xml:space="preserve"'
      ),
    });
    for (const name of ["version", "role", "focusable", "aria-hidden", "xml:space", "aria-label", "data-name"]) {
      it(`refuses text in ${name}`, () =>
        expect(refusal(wrap("", `${name}="Mira Muster"`))).to.contain(name));
    }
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
        css("g:nth-child(n){mask:url(#m)}", '<mask id="m"><g class="x"/></mask>'),
        /im Kreis/,
      ],
      "an id used twice": [wrap('<g id="a"/><g id="a"/>'), /mehrmals/],
      "too many elements": [wrap("<g/>".repeat(2000)), /2000 Elemente/],
      "deep nesting": [wrap("<g>".repeat(40) + "</g>".repeat(40)), /verschachtelt/],
      "variables made of variables": [css(".a{--a:1;--b:var(--a) var(--a)}"), /--b/],
      "huge numbers": [wrap('<path d="M0 0H1e9"/>'), /zu gross/],
      "tiny dashes": [wrap('<path d="M0 0H9" stroke-dasharray=".00001"/>'), /zu aufwendig/],
      "tiny dashes behind a variable": [css(".a{--d:.0001;stroke-dasharray:var(--d)}"), /nur einfache Zahlen/],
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
      "dashes of nothing": [wrap('<path stroke-dasharray="0 0"/>'), /null sein/],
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
