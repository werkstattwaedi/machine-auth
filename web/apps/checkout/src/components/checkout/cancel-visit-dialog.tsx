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
import {
  asCancelRefusal,
  cancelVisitDescription,
  CancelVisitRefusedError,
} from "./cancel-visit"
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
}: {
  open: boolean
  /** Stays set while the dialog fades out. */
  visit: VisitToCancel | null
  onClose: () => void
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
    } catch (err) {
      // Already toasted. Trying again only helps when it wasn't a refusal.
      setBusy(false)
      if (err instanceof CancelVisitRefusedError) onClose()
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
    onClose()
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
            onClick={(e) => {
              // Stay open until the server answered.
              e.preventDefault()
              void confirm()
            }}
          >
            Besuch stornieren
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
