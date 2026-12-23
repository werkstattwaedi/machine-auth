// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The runtime itself runs in a real frame: e2e/mcp-pages.spec.ts and
// e2e/mcp-sandbox.spec.ts.

import { describe, expect, it } from "vitest"
import type { McpPage } from "@oww/shared"
import { frameDocument, pageLabels, selectionFrom } from "./document"

const ANNA = "person_AAAAAAAAAAAAAAAAAAAAAAAA"
const BRUNO = "person_BBBBBBBBBBBBBBBBBBBBBBBB"
const BILL = "bill_CCCCCCCCCCCCCCCCCCCCCCCC"

const PAGE: McpPage = {
  pageId: "p1",
  title: "Offen",
  html: '<p>x</p><template shadowrootmode="closed"></template>',
  data: {
    bills: {
      columns: [
        { name: "id", label: "Rechnung", type: "record" },
        { name: "persons", label: "Personen", type: "list" },
      ],
      rows: [[{ label: "RE-1", handle: BILL }, [{ who: { label: "Anna </script><b>", handle: ANNA } }]]],
      truncated: false,
    },
  },
  labels: { [BRUNO]: "Bruno" },
  sources: [],
  canSelect: true,
  readAtMs: 0,
  createdAtMs: 0,
  expiresAtMs: 0,
}

describe("pageLabels", () => {
  it("knows the records in the text and everywhere in the data", () => {
    expect(Object.fromEntries(pageLabels(PAGE))).toEqual({
      [ANNA]: "Anna </script><b>",
      [BRUNO]: "Bruno",
      [BILL]: "RE-1",
    })
  })
})

describe("frameDocument", () => {
  it("hands over the data before Claude's HTML, and no value becomes markup", () => {
    const html = frameDocument(PAGE, pageLabels(PAGE))
    const doc = new DOMParser().parseFromString(html, "text/html")
    expect(doc.querySelectorAll("script")).toHaveLength(1)
    expect(doc.querySelector("b")).toBeNull()
    expect(doc.body.querySelector("p")!.textContent).toBe("x")
    const input = /owwRuntime\((\{"data".*\})\)\}\)\(\)$/.exec(doc.querySelector("script")!.text)![1]
    expect(JSON.parse(input).data).toEqual(PAGE.data)
  })

  it("leaves no shadow root the runtime could not look into", () => {
    expect(frameDocument(PAGE, new Map())).not.toMatch(/<template shadowrootmode/i)
  })
})

describe("selectionFrom", () => {
  const labels = pageLabels(PAGE)
  const select = (handles: unknown, more = {}) =>
    selectionFrom({ type: "oww:select", handles, ...more }, labels)

  it("takes handles of the page, each once", () => {
    expect(select([BILL, ANNA, BILL])).toEqual([BILL, ANNA])
    expect(select([])).toEqual([])
  })

  it.each([
    ["a name", ["Anna"]],
    ["a name after a handle", [BILL, "Anna"]],
    ["a handle of something else", ["bill_DDDDDDDDDDDDDDDDDDDDDDDD"]],
    ["a record", [{ handle: BILL, label: "Anna" }]],
    ["a text", BILL],
    ["something like a list", { 0: BILL, length: 1 }],
    ["too many", Array(501).fill(BILL)],
    ["nothing", undefined],
  ])("refuses %s", (_what, handles) => {
    expect(select(handles)).toBeNull()
  })

  it("refuses anything beside the list, and other messages", () => {
    expect(select([BILL], { note: "Anna" })).toBeNull()
    expect(selectionFrom({ type: "other", handles: [BILL] }, labels)).toBeNull()
    for (const message of [null, undefined, "Anna", [BILL]]) {
      expect(selectionFrom(message, labels)).toBeNull()
    }
  })
})
