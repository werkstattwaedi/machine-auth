// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Declarative registry of domain verification slices (`docs/domains/<domainId>.md`).
 *
 * Pre-deploy `/verify-dossiers` runs each domain's headless `fast-check`
 * invariant suite and spawns one parallel driver subagent + one fresh-eyes
 * `visual-reviewer` subagent per domain via `npm run verify`.
 */

export interface DossierDomainSpec {
  domainId: string;
  title: string;
  codePrefix: string;
  charterPath: string;
  invariantScript: string;
  /** Primary apps exercised by this domain's prose journeys. */
  apps: ReadonlyArray<"checkout" | "admin" | "mcp">;
}

export const DOSSIER_DOMAINS: readonly DossierDomainSpec[] = [
  {
    domainId: "billing",
    title: "Billing & Checkout Settlement",
    codePrefix: "BIL",
    charterPath: "docs/domains/billing.md",
    invariantScript: "test:billing:invariants",
    apps: ["checkout", "admin"],
  },
];

export function findDossierDomain(domainId: string): DossierDomainSpec | undefined {
  return DOSSIER_DOMAINS.find((d) => d.domainId === domainId);
}
