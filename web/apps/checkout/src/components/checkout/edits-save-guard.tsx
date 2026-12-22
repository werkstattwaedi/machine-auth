// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useRef } from "react"
import { registerEditsSave } from "./kiosk-session-guard"
import { useWizardContext } from "./wizard-context"

/** Lets whatever wipes the session store the running visit's edits first. */
export function EditsSaveGuard() {
  // Optional until the wizard context has it (branch wip/872-roster).
  const { saveRosterNow } = useWizardContext() as {
    saveRosterNow?: () => Promise<boolean>
  }
  const latest = useRef(saveRosterNow)
  useEffect(() => {
    latest.current = saveRosterNow
  })
  useEffect(
    () => registerEditsSave(async () => (await latest.current?.()) ?? false),
    [],
  )
  return null
}
