// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Runs inside the sandboxed frame before anything Claude wrote (ADR-0055).
 * Imported as text and handed over with the page's data, so it can't use
 * anything from outside this function.
 *
 * The frame's sandbox and policy are what keeps the names in. This adds
 * hurdles where neither has a say: WebRTC, <link> hints and links opened in a
 * new tab. The ways we know are in e2e/mcp-sandbox.spec.ts; a script that sets
 * out to find another may well do so.
 */
function owwRuntime({ data, labels }) {
  // Kept, so that Claude's code can't change what they do here.
  const app = window.top
  const post = app.postMessage.bind(app)
  const { apply } = Reflect
  const names = new Map(Object.entries(labels))

  window.oww = {
    data,
    label: (handle) => names.get(handle) ?? handle,
    select: (handles) => {
      // A row without a person has no handle.
      const chosen = [...new Set(handles)].filter((handle) => handle != null)
      post({ type: "oww:select", handles: chosen }, "*")
    },
  }

  // --- Elements a page must not get hold of, in every way there is to one.
  // <link> asks other servers (prerender, preconnect); a frame inside this one
  // would come with a fresh RTCPeerConnection.
  const BANNED = "link, meta, iframe, frame, object, embed, fencedframe"
  const BANNED_NAME = /^(?:.*:)?(?:link|meta|iframe|frame|object|embed|fencedframe)$/i
  const BANNED_TAG = /(<\/?)(?=(?:link|meta|iframe|frame|object|embed|fencedframe)\b)/gi

  // Our own, which could be copied; the policy it brought stays.
  document.querySelector("meta").remove()
  for (const name of Object.getOwnPropertyNames(window)) {
    if (/^(webkit|moz)?RTC|^WebTransport/.test(name)) delete window[name]
  }
  delete window.DOMParser
  delete window.XSLTProcessor
  delete DOMImplementation.prototype.createDocument
  for (const holder of [Element.prototype, ShadowRoot.prototype, Document]) {
    for (const name of Object.getOwnPropertyNames(holder)) {
      if (/^(set|parse)HTML/.test(name)) delete holder[name]
    }
  }

  const { createElement, createElementNS } = Document.prototype
  const harmless = (given) => {
    const name = `${given}`
    return BANNED_NAME.test(name) ? "x-off" : name
  }
  Document.prototype.createElement = function (name) {
    return apply(createElement, this, [harmless(name)])
  }
  Document.prototype.createElementNS = function (namespace, name) {
    return apply(createElementNS, this, [namespace, harmless(name)])
  }
  const { define } = CustomElementRegistry.prototype
  // Without its options, which can extend a <link>.
  CustomElementRegistry.prototype.define = function (name, element) {
    return apply(define, this, [name, element])
  }

  // Our policy sends every text that becomes HTML through here: innerHTML,
  // insertAdjacentHTML, document.write and so on. An unfinished tag at the end
  // goes, or a second document.write could complete it. The observer below
  // can't look into a declared shadow root, so there is none. A browser without
  // trusted types only has the observer, but no prerender hints either.
  window.trustedTypes?.createPolicy("default", {
    createHTML: (html) =>
      html
        .replace(BANNED_TAG, "$1x-")
        .replace(/shadowrootmode/gi, "data-off")
        .replace(/<\/?[a-z]*$/i, ""),
  })
  // What the lines above rely on.
  Object.freeze(RegExp.prototype)
  Object.defineProperty(String.prototype, "replace", { writable: false, configurable: false })

  // --- Links. A click that opens a new tab leaves the sandbox, and one within
  // the page is a navigation, too, which the policy blocks along with the page.
  const LINK = "a, area"
  const targetOf = (link) => (link.href?.animVal ?? link.getAttribute("href") ?? "").trim()
  const follow = (event) => {
    const link = event.composedPath().find((node) => node.matches?.(LINK) && targetOf(node))
    if (!link) return
    event.preventDefault()
    if (targetOf(link)[0] === "#" && event.type === "click") {
      document.getElementById(targetOf(link).slice(1))?.scrollIntoView()
    }
  }
  addEventListener("click", follow, true)
  addEventListener("auxclick", follow, true)
  // For the browser's own menu, which has "open in a new tab" as well.
  const unlink = (link) => {
    for (const { name, value } of [...link.attributes]) {
      if (/^(xlink:)?href$/.test(name) && value.trim()[0] !== "#") link.removeAttribute(name)
    }
  }

  // --- Names in place of handles, and what the above has missed. Finds more
  // than handles; only what the page was given a name for is replaced.
  // One may follow right after another: users/…/users/…
  const HANDLE =
    /(?<![\w-])(?:hidden_[\w-]{20,}|(?<!(?<![\w-]{20})\/)[a-z_]+\/(?!hidden_)[\w-]{20,}(?:\/items\/[\w-]{20,})?)/g
  const visit = (root) => {
    if (root.nodeType === 1) {
      if (root.matches(BANNED)) return root.remove()
      root.querySelectorAll(BANNED).forEach((banned) => banned.remove())
      if (root.matches(LINK)) unlink(root)
      root.querySelectorAll(LINK).forEach(unlink)
    }
    const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    // The walker starts at its root, which may be a text itself.
    for (let node = root.nodeType === 3 ? root : texts.nextNode(); node; node = texts.nextNode()) {
      if (node.parentNode?.matches?.("script, style")) continue
      const shown = node.data.replace(HANDLE, (handle) => names.get(handle) ?? handle)
      if (shown !== node.data) node.data = shown
    }
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "childList") record.addedNodes.forEach(visit)
      else if (record.type === "characterData") visit(record.target)
      else if (record.target.matches(LINK)) unlink(record.target)
    }
  })
  const watch = (root) =>
    observer.observe(root, {
      childList: true,
      characterData: true,
      subtree: true,
      attributeFilter: ["href"],
    })
  watch(document)

  // The observer doesn't see into a shadow root unless told to, and a click
  // doesn't tell what is in a closed one.
  const { attachShadow } = Element.prototype
  Element.prototype.attachShadow = function (init) {
    const root = apply(attachShadow, this, [{ ...init, mode: "open" }])
    watch(root)
    return root
  }

  // --- Nobody else would notice: Claude never sees its page, and the person
  // can't tell an empty one from a broken one.
  const broken = () => {
    if (document.getElementById("oww-broken")) return
    const note = document.createElement("p")
    note.id = "oww-broken"
    note.style.cssText = "margin:0 0 16px;padding:8px 12px;background:#fdecea;color:#7a1f16"
    note.textContent = "Ein Teil dieser Seite funktioniert nicht. Sag es Claude."
    document.body?.prepend(note)
  }
  // Without `error` it is one of the browser's own notices (ResizeObserver).
  addEventListener("error", (event) => event.error && broken())
  addEventListener("securitypolicyviolation", (event) => {
    if (event.effectiveDirective === "script-src-attr") broken()
  })
}
