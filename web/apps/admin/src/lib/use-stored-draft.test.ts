// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { act, renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { useStoredDraft } from "./use-stored-draft"

type Doc = { a: string; b?: number }

function setup(initial: Doc) {
  const hook = renderHook(
    ({ stored, saving }: { stored: Doc | undefined; saving?: boolean }) =>
      useStoredDraft<Doc>(stored, initial, saving),
    { initialProps: { stored: initial as Doc | undefined } as { stored: Doc | undefined; saving?: boolean } },
  )
  return { ...hook, form: () => hook.result.current }
}

describe("useStoredDraft", () => {
  it("is dirty only while the content differs, whatever the key order", () => {
    const { form } = setup({ a: "1", b: 2 })
    act(() => form().setDraft({ a: "x", b: 2 }))
    expect(form().dirty).toBe(true)
    act(() => form().setDraft({ b: 2, a: "1" }))
    expect(form().dirty).toBe(false)
  })

  it("follows the stored doc without own edits", () => {
    const { form, rerender } = setup({ a: "1" })
    rerender({ stored: { a: "2" } })
    expect(form()).toMatchObject({ draft: { a: "2" }, dirty: false, conflict: false, epoch: 1 })
  })

  it("keeps own edits and reports the conflict, until one side is taken", () => {
    const { form, rerender } = setup({ a: "1" })
    act(() => form().setDraft({ a: "mine" }))
    rerender({ stored: { a: "theirs" } })
    expect(form()).toMatchObject({ draft: { a: "mine" }, dirty: true, conflict: true })
    act(() => form().takeStored())
    expect(form()).toMatchObject({ draft: { a: "theirs" }, dirty: false, conflict: false })
  })

  it("sees no conflict when both made the same change", () => {
    const { form, rerender } = setup({ a: "1" })
    act(() => form().setDraft({ a: "2" }))
    rerender({ stored: { a: "2" } })
    expect(form()).toMatchObject({ dirty: false, conflict: false })
  })

  it("keeps the edits when the doc is deleted", () => {
    const { form, rerender } = setup({ a: "1" })
    act(() => form().setDraft({ a: "mine" }))
    rerender({ stored: undefined })
    expect(form()).toMatchObject({ draft: { a: "mine" }, dirty: true, conflict: false })
  })

  it("doesn't fall back to the old doc between the save and its snapshot", () => {
    const { form, rerender } = setup({ a: "1" })
    act(() => form().setDraft({ a: "mine " }))
    act(() => form().markSaved())
    expect(form()).toMatchObject({ draft: { a: "mine " }, dirty: false })
    // The server has tidied it up.
    rerender({ stored: { a: "mine" } })
    expect(form()).toMatchObject({ draft: { a: "mine" }, dirty: false, conflict: false })
  })

  it("takes its own snapshot arriving before the answer for no conflict", () => {
    const { form, rerender } = setup({ a: "1" })
    act(() => form().setDraft({ a: "mine " }))
    rerender({ stored: { a: "mine" }, saving: true })
    expect(form().conflict).toBe(false)
    act(() => form().markSaved())
    rerender({ stored: { a: "mine" }, saving: false })
    expect(form()).toMatchObject({ draft: { a: "mine" }, dirty: false, conflict: false })
  })
})
