// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Runs inside the sandboxed frame before anything Claude wrote (ADR-0055).
 * Imported as text and handed over with the page's data, so it can't use
 * anything from outside this function.
 *
 * The frame's sandbox and policy are what keeps the names in. This only adds
 * hurdles for WebRTC, which neither of them stops; a script that sets out to
 * get past them can (what is left: e2e/mcp-sandbox.spec.ts).
 */
function owwRuntime({ data, labels }) {
  // Kept, so that Claude's code can't change what they do here.
  const app = window.top
  const post = app.postMessage.bind(app)
  const names = new Map(Object.entries(labels))

  for (const name of Object.getOwnPropertyNames(window)) {
    if (/^(webkit|moz)?RTC|^WebTransport/.test(name)) delete window[name]
  }

  window.oww = {
    data,
    label: (handle) => names.get(handle) ?? handle,
    select: (handles) => post({ type: "oww:select", handles: Array.from(handles) }, "*"),
  }

  // A frame inside this one would come with a fresh RTCPeerConnection. It is
  // removed before its document has loaded.
  const NESTED = "iframe, frame, object, embed, fencedframe"
  const HANDLE = /(?<![A-Za-z0-9_-])[a-z]+_[A-Za-z0-9_-]{20,}/g

  const visit = (root) => {
    if (root.nodeType === 1) {
      if (root.matches(NESTED)) return root.remove()
      root.querySelectorAll(NESTED).forEach((nested) => nested.remove())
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
      if (record.type === "characterData") visit(record.target)
      else record.addedNodes.forEach(visit)
    }
  })
  const watch = (root) =>
    observer.observe(root, { childList: true, characterData: true, subtree: true })
  watch(document)

  // The observer doesn't see into a shadow root unless told to. One made by
  // markup it can't be told about: frameDocument() turns those off in Claude's
  // HTML, this in what a script adds.
  delete Element.prototype.setHTMLUnsafe
  delete ShadowRoot.prototype.setHTMLUnsafe
  const { attachShadow } = Element.prototype
  Element.prototype.attachShadow = function (init) {
    const root = attachShadow.call(this, init)
    watch(root)
    return root
  }
}
