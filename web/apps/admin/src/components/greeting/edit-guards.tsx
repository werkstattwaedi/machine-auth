// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useBlocker } from "@tanstack/react-router"
import type { RefObject } from "react"
import { AlertTriangle } from "lucide-react"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import { Button } from "@modules/components/ui/button"

/**
 * Asks before unsaved edits are left behind — by a link, the browser's back
 * button or closing the tab (there with the browser's own question).
 */
export function UnsavedChangesGuard({
  dirty,
  saving,
  leaving,
}: {
  dirty: boolean
  /** Nothing to discard then; only closing the tab could still lose it. */
  saving: boolean
  /** Set right before a navigation that follows a save or a delete. */
  leaving?: RefObject<boolean>
}) {
  const unsaved = () => dirty && !leaving?.current
  const blocker = useBlocker({
    shouldBlockFn: () => unsaved() && !saving,
    enableBeforeUnload: unsaved,
    withResolver: true,
  })
  return (
    <ConfirmDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open) blocker.reset?.()
      }}
      title="Änderungen verwerfen?"
      confirmLabel="Verwerfen"
      destructive
      onConfirm={() => blocker.proceed?.()}
    />
  )
}

/** Another admin saved (or deleted) what is being edited here. */
export function ConflictNotice({
  message,
  onTakeStored,
}: {
  message: string
  onTakeStored?: () => void
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900"
    >
      <AlertTriangle className="size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 basis-56">{message}</span>
      {onTakeStored && (
        <Button type="button" variant="outline" size="sm" onClick={onTakeStored}>
          Neuen Stand laden
        </Button>
      )}
    </div>
  )
}
