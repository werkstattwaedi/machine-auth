// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// The Hosting emulator's config for test runs (see port-block.ts): the "mcp"
// site of firebase.json, so the e2e suite meets the rewrites and headers that
// get deployed, and not a copy of them.

export interface HostingConfig {
  target?: string;
  public: string;
  predeploy?: string[];
  ignore?: string[];
  rewrites?: Record<string, unknown>[];
  headers?: {
    source?: string;
    regex?: string;
    headers: { key: string; value: string }[];
  }[];
}

/** Where `npm run build:e2e -w @oww/mcp` puts the app. */
export const MCP_E2E_BUILD = "web/apps/mcp/dist-e2e";

/** The app talks to emulators on this machine; everything else stays as is. */
function allowEmulators(policy: string): string {
  return policy
    .split("; ")
    .map((directive) =>
      /^(connect|frame)-src /.test(directive)
        ? `${directive} http://127.0.0.1:* http://localhost:*`
        : directive
    )
    .join("; ");
}

export function mcpHostingForTests(hosting: HostingConfig[]): HostingConfig {
  const site = hosting.find((h) => h.target === "mcp");
  if (!site) throw new Error('firebase.json has no hosting target "mcp"');
  const { target: _target, predeploy: _predeploy, ...rest } = site;
  return {
    ...rest,
    public: MCP_E2E_BUILD,
    headers: rest.headers?.map((entry) => ({
      ...entry,
      headers: entry.headers.map((h) =>
        h.key === "Content-Security-Policy" ? { ...h, value: allowEmulators(h.value) } : h
      ),
    })),
  };
}
