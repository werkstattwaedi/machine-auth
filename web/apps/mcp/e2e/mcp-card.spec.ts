// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The card under save_page (ADR-0055). The spec plays the chat app: it shows
// the card in a sandboxed frame with the policy the MCP Apps specification
// sets, and answers its messages.

import { test, expect, type Page } from "@playwright/test"
import { clearMcp } from "./helpers"
import { callTool, cardOf, connectedToken } from "./mcp-tool"

const POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:"

interface Sent {
  method: string
  params: Record<string, unknown>
}

/** Shows the card with a tool result; returns the requests it makes. */
async function showCard(page: Page, html: string, text: string) {
  const asked: Sent[] = []
  await page.exposeFunction("asked", (sent: Sent) => void asked.push(sent))
  await page.setContent("<iframe sandbox='allow-scripts'></iframe>")
  await page.evaluate(
    ({ html, text }) => {
      const frame = document.querySelector("iframe")!
      const send = (message: object) =>
        frame.contentWindow!.postMessage({ jsonrpc: "2.0", ...message }, "*")
      window.addEventListener("message", ({ source, data }) => {
        if (source !== frame.contentWindow) return
        if (data.method === "ui/notifications/initialized") {
          send({
            method: "ui/notifications/tool-result",
            params: { content: [{ type: "text", text }] },
          })
        } else if (data.method === "ui/notifications/size-changed") {
          frame.style.height = `${data.params.height}px`
        } else if (data.id !== undefined) {
          if (data.method !== "ui/initialize") {
            void (window as unknown as { asked: (sent: Sent) => void }).asked(data)
          }
          send({ id: data.id, result: { hostContext: { theme: "light" } } })
        }
      })
      frame.srcdoc = html
    },
    {
      html: html.replace(
        "<meta",
        `<meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta`,
      ),
      text,
    },
  )
  return { card: page.frameLocator("iframe"), asked }
}

test.describe("Card in the chat", () => {
  test.beforeEach(clearMcp)
  test.afterAll(clearMcp)

  test("opens the page and tells Claude to go on with the selection", async ({ page }) => {
    const token = await connectedToken()
    const saved = await callTool(token, "save_page", {
      title: "Test",
      html: "<script>oww.select([])</script>",
      data: {},
    })
    const { link, page: id } = JSON.parse(saved)
    const { card, asked } = await showCard(page, await cardOf(token, "save_page"), saved)

    await card.getByRole("button", { name: "Seite öffnen" }).click()
    await expect.poll(() => asked.map((a) => a.method)).toEqual(["ui/open-link"])
    expect(asked[0].params).toEqual({ url: link })

    await card.getByRole("button", { name: "Mit Auswahl weiterfahren" }).click()
    await expect.poll(() => asked.map((a) => a.method)).toEqual(["ui/open-link", "ui/message"])
    expect(asked[1].params.role).toBe("user")
    expect(JSON.stringify(asked[1].params.content)).toContain(id)
  })

  test("offers nothing to go on with when the page has no selection", async ({ page }) => {
    const token = await connectedToken()
    const saved = await callTool(token, "save_page", { title: "Test", html: "<p>x</p>", data: {} })
    const { card } = await showCard(page, await cardOf(token, "save_page"), saved)
    await expect(card.getByRole("button", { name: "Seite öffnen" })).toBeEnabled()
    await expect(card.getByRole("button", { name: "Mit Auswahl weiterfahren" })).toBeHidden()
  })
})
