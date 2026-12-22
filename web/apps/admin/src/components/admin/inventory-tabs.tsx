// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Tab bar of the Inventar workspace. The four surfaces are separate
// routes (deep-linkable) that share this bar so they read as one
// workspace: Durchsuchen · Import · Preislisten · Etiketten.

import { FileText, GitCompare, List, Tag } from "lucide-react"
import { SectionTabs, type SectionTab } from "./section-tabs"

const TABS: readonly SectionTab[] = [
  { to: "/materials", label: "Durchsuchen", icon: List, exact: true },
  { to: "/materials/import", label: "Import", icon: GitCompare },
  { to: "/price-lists", label: "Preislisten", icon: FileText },
  { to: "/materials/labels", label: "Etiketten", icon: Tag },
]

export function InventoryTabs() {
  return <SectionTabs tabs={TABS} />
}
