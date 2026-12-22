// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@modules/components/ui/alert-dialog"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { useFunctions } from "@modules/lib/firebase-context"
import { rpcCallable } from "@modules/lib/rpc"
import { asCancelRefusal, cancelVisitDescription } from "./cancel-visit"
import { useWizardContext } from "./wizard-context"

export interface VisitToCancel {
  checkoutId: string
  openedAt: Date | null
}

/**
 * "Besuch stornieren?" (CHK-57). Takes the visit as it was when the dialog
 * opened instead of reading the open checkout: the cancelled one drops out
 * of that query, possibly before the callable answers.
 */
export function CancelVisitDialog({
  open,
  visit,
  onClose,
  onBusyChange,
}: {
  open: boolean
  /** Stays set while the dialog fades out. */
  visit: VisitToCancel | null
  onClose: () => void
  /** From the click until the page is reset, or the cancelling failed. */
  onBusyChange?: (busy: boolean) => void
}) {
  const functions = useFunctions()
  const { kiosk, startOver, resetWizard } = useWizardContext()
  const cancel = useAsyncMutation({
    context: "checkout.cancelVisit",
    errorMessage: "Besuch konnte nicht storniert werden. Bitte erneut versuchen.",
  })
  // Held until the page is reset, beyond the callable's own loading state.
  const [busy, setBusy] = useState(false)

  const confirm = async () => {
    if (busy || !visit) return
    setBusy(true)
    onBusyChange?.(true)
    // First, or the page behind changes under it: the cancelled visit can be
    // gone from there before the callable answers.
    onClose()
    try {
      await cancel.mutate(async () => {
        try {
          await rpcCallable<{ checkoutId: string }, { cancelled: true }>(
            functions,
            "billingCall",
            "cancelVisit",
          )({ checkoutId: visit.checkoutId })
        } catch (err) {
          throw asCancelRefusal(err)
        }
      })
    } catch {
      // Already toasted.
      setBusy(false)
      onBusyChange?.(false)
      return
    }
    // The callable's answer drives this, not the checkout: a badge session
    // may not read a cancelled one.
    if (kiosk) {
      await startOver({ cancelledHint: true })
      return
    }
    await resetWizard()
    setBusy(false)
    onBusyChange?.(false)
    toast.success("Besuch storniert, es entstehen keine Kosten.")
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose()
      }}
    >
      <AlertDialogContent data-testid="cancel-visit-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Besuch stornieren?</AlertDialogTitle>
          <AlertDialogDescription>
            {cancelVisitDescription(visit?.openedAt ?? null)}
          </AlertDialogDescription>
          <p className="text-xs text-muted-foreground">
            Gedacht für einen Besuch, der aus Versehen gestartet wurde.
          </p>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Zurück</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={() => void confirm()}
          >
            Besuch stornieren
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
