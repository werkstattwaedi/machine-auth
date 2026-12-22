// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { RouterProvider, createRouter } from "@tanstack/react-router"
import { FileQuestion } from "lucide-react"
import { withEnvLabel } from "@oww/shared"
import { EmptyState } from "@modules/components/empty-state"
import { routeTree } from "./routeTree.gen"
import "@modules/index.css"

document.title = withEnvLabel(import.meta.env.VITE_ENV_LABEL, document.title)

const router = createRouter({
  routeTree,
  defaultNotFoundComponent: () => (
    <EmptyState icon={FileQuestion} title="Diese Seite gibt es nicht" />
  ),
})

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)
