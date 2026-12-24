// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Declarative registry of domain verification slices and their parallel
 * Playwright dossier legs.
 *
 * IMPORTANT: Keep this module free of third-party imports so CI's lightweight
 * matrix-selection job (`npx --yes tsx@4 scripts/run-dossier-leg.ts --list-json`)
 * runs in ~2s without `npm ci`.
 */

export interface DossierLegSpec {
  /** Globally unique leg identifier for CI matrix & artifacts (e.g. `billing-checkout`). */
  legId: string;
  /** Parent domain ID matching `.dossier/<domainId>/` and `docs/domains/<domainId>.md`. */
  domainId: string;
  /** App workspace under `web/apps/<app>`. */
  app: "checkout" | "admin" | "mcp";
  /** JSON suite file prefix (`<suiteName>-journeys.json`). */
  suiteName: string;
  /** Playwright config inside `web/apps/<app>/`. */
  playwrightConfig: string;
  /** Isolated Vite port used by this leg's Playwright webServer. */
  vitePort: number;
}

export interface DossierDomainSpec {
  domainId: string;
  title: string;
  codePrefix: string;
  charterPath: string;
  invariantScript: string;
  legs: DossierLegSpec[];
}

export const DOSSIER_DOMAINS: readonly DossierDomainSpec[] = [
  {
    domainId: "billing",
    title: "Billing & Checkout Settlement",
    codePrefix: "BIL",
    charterPath: "docs/domains/billing.md",
    invariantScript: "test:billing:invariants",
    legs: [
      {
        legId: "billing-checkout",
        domainId: "billing",
        app: "checkout",
        suiteName: "checkout",
        playwrightConfig: "playwright.dossier.config.ts",
        vitePort: 5288,
      },
      {
        legId: "billing-admin",
        domainId: "billing",
        app: "admin",
        suiteName: "admin",
        playwrightConfig: "playwright.dossier.config.ts",
        vitePort: 5289,
      },
    ],
  },
];

export const DOSSIER_LEGS: readonly DossierLegSpec[] = DOSSIER_DOMAINS.flatMap(
  (d) => d.legs,
);

export function findDossierLeg(legId: string): DossierLegSpec | undefined {
  return DOSSIER_LEGS.find((l) => l.legId === legId);
}

export function findDossierDomain(domainId: string): DossierDomainSpec | undefined {
  return DOSSIER_DOMAINS.find((d) => d.domainId === domainId);
}
