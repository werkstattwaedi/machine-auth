// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * The card a chat shows under `save_page` (ADR-0055): an MCP App, served as a
 * `ui://` resource. It opens the page and tells Claude to go on, so nobody has
 * to type that they are done. Apps without MCP Apps, such as Claude Code, only
 * see the text with the link.
 *
 * The card runs at the app's side, so it gets nothing but the text result
 * Claude has, too: never a name.
 */

import type { McpServer } from "@modelcontextprotocol/server";

export const PAGE_CARD_URI = "ui://oww/page-card.html";
/** What makes a resource an MCP App. */
const APP_MIME_TYPE = "text/html;profile=mcp-app";

/** For `registerTool`: which card belongs to the results of a tool. */
export const PAGE_CARD_META = { ui: { resourceUri: PAGE_CARD_URI } };

/**
 * Speaks the few messages it needs by itself (MCP Apps, 2026-01-26): the
 * official client would be 260 KB inline.
 */
const PAGE_CARD_HTML = `<!doctype html>
<html lang="de">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>Seite</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    padding: 12px;
    font: 14px/1.4 var(--font-sans, system-ui, sans-serif);
    color: var(--color-text-primary, light-dark(#141413, #faf9f5));
    background: transparent;
  }
  div { display: flex; flex-wrap: wrap; gap: 8px; }
  button {
    min-height: 44px;
    padding: 0 16px;
    font: inherit;
    font-weight: 500;
    color: inherit;
    background: transparent;
    border: 1px solid var(--color-border-secondary, light-dark(#1f1e1d4d, #dedcd14d));
    border-radius: var(--border-radius-md, 8px);
    cursor: pointer;
  }
  #open {
    color: var(--color-text-inverse, light-dark(#fff, #141413));
    background: var(--color-background-inverse, light-dark(#141413, #faf9f5));
    border-color: transparent;
  }
  button:focus-visible { outline: 2px solid var(--color-ring-info, #4682d5); outline-offset: 2px; }
  button:disabled { opacity: .5; cursor: default; }
  p { margin: 8px 0 0; }
  [hidden] { display: none; }
</style>
<div>
  <button id="open" disabled>Seite öffnen</button>
  <button id="go" hidden>Mit Auswahl weiterfahren</button>
</div>
<p id="problem" role="status" hidden>Das hat nicht geklappt.</p>
<script>
  const $ = (id) => document.getElementById(id);
  const host = window.parent;
  const waiting = new Map();
  let lastId = 0;
  let saved = null;

  const notify = (method, params) => host.postMessage({ jsonrpc: "2.0", method, params }, "*");
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      waiting.set(id, { resolve, reject });
      host.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
    });

  function showResult(result) {
    try {
      saved = result.isError ? null : JSON.parse(result.content.find((c) => c.type === "text").text);
    } catch {
      saved = null;
    }
    $("open").disabled = !saved?.link;
    $("go").hidden = !saved?.selectable;
  }

  function useLook(context) {
    const { theme, styles } = context ?? {};
    const root = document.documentElement.style;
    if (theme) root.colorScheme = theme;
    for (const [name, value] of Object.entries(styles?.variables ?? {})) {
      if (value) root.setProperty(name, value);
    }
  }

  window.addEventListener("message", ({ source, data }) => {
    if (source !== host || data?.jsonrpc !== "2.0") return;
    const { id, method, params } = data;
    if (!method) {
      const call = waiting.get(id);
      waiting.delete(id);
      if (data.error) call?.reject(data.error);
      else call?.resolve(data.result);
    } else if (method === "ui/notifications/tool-result") showResult(params);
    else if (method === "ui/notifications/host-context-changed") useLook(params);
    else if (id !== undefined) {
      const known = method === "ping" || method === "ui/resource-teardown";
      host.postMessage(
        known
          ? { jsonrpc: "2.0", id, result: {} }
          : { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } },
        "*",
      );
    }
  });

  // An answer may take as long as the person thinks about the app's question,
  // so the buttons stay usable meanwhile.
  async function ask(method, params) {
    $("problem").hidden = true;
    const refused = await request(method, params).then((r) => r?.isError === true, () => true);
    // Not opening the link after all is refused, too, but no problem.
    $("problem").hidden = !refused || method === "ui/open-link";
  }
  $("open").onclick = () => ask("ui/open-link", { url: saved.link });
  $("go").onclick = () =>
    ask("ui/message", {
      role: "user",
      content: [
        { type: "text", text: "Ich habe die Auswahl übergeben (Seite " + saved.page + "). Fahr damit weiter." },
      ],
    });

  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "oww-page-card", version: "1" },
    appCapabilities: { availableDisplayModes: ["inline"] },
  }).then((result) => {
    useLook(result.hostContext);
    notify("ui/notifications/initialized", {});
    new ResizeObserver(() => {
      const { width, height } = document.documentElement.getBoundingClientRect();
      notify("ui/notifications/size-changed", {
        width: Math.ceil(width),
        height: Math.ceil(height),
      });
    }).observe(document.documentElement);
  });
</script>
</html>
`;

export function registerPageCard(server: McpServer): void {
  server.registerResource(
    "page-card",
    PAGE_CARD_URI,
    { title: "Card for a saved page", mimeType: APP_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: PAGE_CARD_URI,
          mimeType: APP_MIME_TYPE,
          text: PAGE_CARD_HTML,
          // No `csp`: the card may not reach the network, which is the default.
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    })
  );
}
