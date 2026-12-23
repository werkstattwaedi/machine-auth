// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The runtime itself runs in a real frame: e2e/mcp-pages.spec.ts and
// e2e/mcp-sandbox.spec.ts.

import { describe, expect, it } from "vitest"
import type { McpPage } from "@oww/shared"
import { frameDocument, pageLabels, selectionFrom } from "./document"

const ANNA = "users/AAAAAAAAAAAAAAAAAAAAAAAA"
const BRUNO = "users/BBBBBBBBBBBBBBBBBBBBBBBB"
const BILL = "bills/CCCCCCCCCCCCCCCCCCCCCCCC"

const PAGE: McpPage = {
  pageId: "p1",
  title: [{ text: "Offen" }],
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

  it("lets Claude's scripts run, and none that comes later", () => {
    const html =
      "<html lang='en' class='k'><head><style>p{}</style><script>a</script></head>" +
      '<body class="x"><script nonce="own">if (1 < 2) b("<script>")</script>' +
      "<template><script>c</script></template></body></html>"
    const nonces = [1, 2].map(() => {
      const doc = new DOMParser().parseFromString(
        frameDocument({ ...PAGE, html }, new Map()),
        "text/html",
      )
      const policy = doc.querySelector("meta")!
      expect(policy.nextElementSibling!.tagName, "before any script").toBe("STYLE")
      const nonce = /^script-src 'nonce-([\w-]{36})'; /.exec(policy.content)![1]
      const scripts = [
        ...doc.querySelectorAll("script"),
        ...doc.querySelector("template")!.content.querySelectorAll("script"),
      ]
      expect(scripts.map((script) => script.getAttribute("nonce"))).toEqual(Array(4).fill(nonce))
      expect(scripts.slice(1).map((s) => s.text)).toEqual(["a", 'if (1 < 2) b("<script>")', "c"])
      expect(doc.body.className + doc.documentElement.className).toBe("xk")
      return nonce
    })
    expect(nonces[0]).not.toBe(nonces[1])
  })

  it("leaves out what could reach another server", () => {
    const html =
      "<html><head><link rel=prerender href=//x><meta http-equiv=refresh content=1><base href=//x>" +
      '<script type="SpeculationRules">{"prerender":[{"urls":["//x"]}]}</script>' +
      "</head><body><template><link rel=preconnect href=//x></template><p>x</p>" +
      "<iframe></iframe><object></object></body></html>"
    const result = frameDocument({ ...PAGE, html }, new Map())
    expect(result).toContain("<template></template><p>x</p></body>")
    expect(result).not.toContain("//x")
    // Our own runtime names some of them.
    const markup = result.replace(/<script.*?<\/script>/s, "")
    expect(markup.match(/<(link|meta|base|iframe|object)\b/g)).toEqual(["<meta"])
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
    ["a handle of something else", ["bills/DDDDDDDDDDDDDDDDDDDDDDDD"]],
    ["a record", [{ handle: BILL, label: "Anna" }]],
    ["a text", BILL],
    ["something like a list", { 0: BILL, length: 1 }],
    ["too many", Array(501).fill(BILL)],
    ["nothing", undefined],
  ])("refuses %s", (_what, handles) => {
    expect(select(handles)).toBeNull()
  })

  it("refuses a hidden value, which is no record", () => {
    const hidden = "hidden_EEEEEEEEEEEEEEEEEEEEEEEE"
    const message = { type: "oww:select", handles: [hidden] }
    expect(selectionFrom(message, new Map([[hidden, "Muster"]]))).toBeNull()
  })

  it("refuses anything beside the list, and other messages", () => {
    expect(select([BILL], { note: "Anna" })).toBeNull()
    expect(selectionFrom({ type: "other", handles: [BILL] }, labels)).toBeNull()
    for (const message of [null, undefined, "Anna", [BILL]]) {
      expect(selectionFrom(message, labels)).toBeNull()
    }
  })
})
