// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** The part of fontkit (no types of its own) that the picture compiler uses. */
declare module "fontkit" {
  export interface GlyphRun {
    advanceWidth: number;
    positions: { xAdvance: number; xOffset: number; yOffset: number }[];
    glyphs: {
      path: {
        commands: {
          command: "moveTo" | "lineTo" | "quadraticCurveTo" | "bezierCurveTo" | "closePath";
          args: number[];
        }[];
      };
    }[];
  }
  export interface Font {
    unitsPerEm: number;
    layout(text: string): GlyphRun;
  }
  export function openSync(path: string): Font;
}
