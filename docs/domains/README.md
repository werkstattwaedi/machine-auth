# Domain Charters

Each file in `docs/domains/` defines the **high-altitude contract** of one bounded context across all channels (`Own Device`, `Kiosk`, `Admin`, `Machine Terminal`).

## Why This Exists (and What Does Not Belong Here)

- **ADRs (`docs/adr/`)** explain *why* architectural and technical trade-offs were made.
- **Domain Charters (`docs/domains/`)** define *what must always hold* (intent, hard invariants, state transitions, and core policy matrices) in ~90–120 lines so a human can read an entire domain in 3 minutes.
- **UX & Copy Rubric ([`docs/ux-review.md`](../ux-review.md))** defines cross-cutting screen interaction and German copy standards checked alongside domain charters.
- **Executable & Agentic Verification (`fast-check` models + unified `npm run verify` + `visual-reviewer`)** tests combinatorial mechanics on every PR and produces full-seam visual verification walkthroughs and pre-deploy release dossiers (screens, rendered multi-page PDFs, outbound `EMAIL_CONTRACT` cards; see [ADR-0059](../adr/0059-unified-visual-verification.md)).

### Guardrails Against Spec Bloat & Rot

1. **The Rot Filter (No Mechanisms, Identifiers, or Timers):** Never put database field names (`webAttempts`, `reconciledUntil`), function names, tunable timeouts/schedules (`10 min`, `04:30`, `7 days`), or provider plumbing (`webhook`, `capture`, `PRODUCTION` env) in a Domain Charter. If tuning a timeout, renaming a field, or adding a second payment provider forces a Constitution edit when no business policy changed, the text is at the wrong altitude.
2. **Cap ~90–120 lines per domain.** Express multi-case rules as a state transition or policy table cell, never as parenthetical prose.
3. **Domain boundaries, not UI screens.** Kiosk, Web, and Admin differences appear as columns inside the domain that owns the state, never in separate per-app files.
4. **Evict UI choreography.** Button timers, polling intervals, accordion defaults, sort collations, and German copy live in code, `docs/ux-review.md`, and visual snapshots.
5. **Keep Visual Journeys strictly to frequent everyday flows (3–5 per domain).** Races, retries, caps, and rare edge cases belong in headless invariant/integration tests (and per-PR `## Walkthrough` recordings when UI for a rare state changes).
6. **Human-owned Tier 1 Invariants.** Agents must never weaken or delete a Hard Invariant (`*-INV-*`) without explicit human approval.

## Unified Verification Pipeline (ADR-0059)

| Cadence | What Runs | Purpose |
| :--- | :--- | :--- |
| **1. Every PR (`test.yml`)** | `functions/test/integration/*-invariants.property.test.ts` (~4s/domain) + Playwright `*.spec.ts` (`toHaveScreenshot()`) | Randomized multi-actor `fast-check` sequences asserting every `*-INV-*` rule + deterministic pixel-level layout regression baselines |
| **2. Every UI / PDF / Mail PR (`walkthrough` skill, `walkthrough.yml`)** | Interactive before/after recording via `npm run verify` + fresh-eyes black-box `visual-reviewer` + published `## Walkthrough` prose & media | Show humans and a code-blind reviewer what changed on screens, multi-page PDFs, and `EMAIL_CONTRACT` cards—including rare states outside the 3–5 domain journeys |
| **3. Pre-Deploy at `HEAD` (`/verify-dossiers`)** | Step 0 combined walkthrough of all release UI changes (`npm run walkthrough:release` -> `.dossier/changes/`) + `fast-check` invariants (`npm run dossier:invariants`) + 1 parallel `npm run verify` driver & 1 `visual-reviewer` per domain (`scripts/dossier/registry.ts`) | Record & audit all UI changes of the release together first (with `#PR` per step), then walk & audit all prose journeys in `docs/domains/*.md`, and compile `.dossier/release-dossier.html` + `.dossier/verified-head.json` |
| **4. Post-Staging Deploy (`/smoke-staging`)** | Agent walking live `oww-maco-staging` via `machine-auth-operations/smoke/RUNBOOK.md` (`npm run agent`, sharing `scripts/verify/browser-core.ts`) | Live cloud & third-party seams emulators cannot prove (real Resend delivery, live Wallee space config, Firestore indexes, IAM/secrets, latency) |

## Domains

| File | Prefix | Scope |
| :--- | :--- | :--- |
| [billing.md](billing.md) | `BIL` | Checkout settlement, payment methods (incl. Wallee terminal & online), bills & PDFs, monthly `Sammelrechnung`, corrections, payment booking, financial retention |
