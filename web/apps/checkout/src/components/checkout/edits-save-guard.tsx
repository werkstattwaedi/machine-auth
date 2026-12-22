// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useEffect, useRef } from "react"
import { registerEditsSave } from "./kiosk-session-guard"
import { useWizardContext } from "./wizard-context"

/** Lets whatever wipes the session store the running visit's edits first. */
export function EditsSaveGuard() {
  const { saveRosterNow } = useWizardContext()
  const latest = useRef(saveRosterNow)
  useEffect(() => {
    latest.current = saveRosterNow
  })
  useEffect(() => registerEditsSave(() => latest.current()), [])
  return null
}
