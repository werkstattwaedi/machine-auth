// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { onRequest } from "firebase-functions/v2/https";
import { createMcpApp } from "./app";

/**
 * The MCP server (ADR-0055). Public: it authenticates by its own tokens.
 * Few people use it, so the instance limit caps what a flood can cost.
 */
export const mcp = onRequest(
  { memory: "512MiB", timeoutSeconds: 60, maxInstances: 5 },
  createMcpApp()
);
