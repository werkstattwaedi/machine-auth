// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { ExternalLink } from "lucide-react"
import { Button } from "@modules/components/ui/button"

/**
 * To the page that links Google to the account, in place of another address
 * if one is linked. In a tab of its own: what was open here goes on after it.
 */
export function LinkGoogle() {
  const adminDomain = import.meta.env.VITE_ADMIN_DOMAIN
  if (!adminDomain) return null
  return (
    <Button variant="link" asChild>
      <a href={`https://${adminDomain}/link-account?start=1`} target="_blank" rel="noreferrer">
        In der Admin-App verknüpfen
        <ExternalLink aria-hidden />
      </a>
    </Button>
  )
}
