// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute, redirect } from "@tanstack/react-router"
import { MCP_PAGE_PATHS } from "@oww/shared"

export const Route = createFileRoute("/")({
  beforeLoad: () => {
    throw redirect({ to: MCP_PAGE_PATHS.connections })
  },
})
