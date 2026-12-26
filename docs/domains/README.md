# Domain Charters

Each file in `docs/domains/` defines the **high-altitude contract** of one bounded context across all channels (`Own Device`, `Kiosk`, `Admin`, `Machine Terminal`).

## Why This Exists (and What Does Not Belong Here)

- **ADRs (`docs/adr/`)** explain *why* architectural and technical trade-offs were made.
- **Domain Charters (`docs/domains/`)** define *what must always hold* (intent, hard invariants, state transitions, and core policy matrices) in ~100–140 lines so a human can read an entire domain in 3 minutes.
- **Executable Verification (`fast-check` models + full-seam journey tests)** holds all combinatorial mechanics and produces visual verification dossiers (screens, rendered PDFs, outbound emails).

### Guardrails Against Spec Bloat & Rot

1. **The Rot Filter (No Mechanisms, Identifiers, or Timers):** Never put database field names (`webAttempts`, `reconciledUntil`), function names, tunable timeouts/schedules (`10 min`, `04:30`, `7 days`), or provider plumbing (`webhook`, `capture`, `PRODUCTION` env) in a Domain Charter. If tuning a timeout, renaming a field, or adding a second payment provider forces a Constitution edit when no business policy changed, the text is at the wrong altitude.
2. **Cap ~90–110 lines per domain.** Express multi-case rules as a state transition or policy table cell, never as parenthetical prose.
3. **Domain boundaries, not UI screens.** Kiosk, Web, and Admin differences appear as columns inside the domain that owns the state, never in separate per-app files.
4. **Evict UI choreography.** Button timers, polling intervals, accordion defaults, sort collations, and German copy live in code and visual snapshots.
5. **Keep Visual Journeys strictly to frequent everyday flows (3–5 per domain).** Races, retries, caps, and rare edge cases belong in headless invariant/integration tests.
6. **Human-owned Tier 1 Invariants.** Agents must never weaken or delete a Hard Invariant (`*-INV-*`) without explicit human approval.

## Verification Pipeline

| Cadence | What Runs | Purpose |
| :--- | :--- | :--- |
| **1. Every PR (`test.yml`)** | `functions/test/integration/*-invariants.property.test.ts` (inside `mocha:integration`, ~4s/domain) | Randomized multi-actor `fast-check` sequences asserting every `*-INV-*` rule against Firestore + Auth emulators |
| **2. Every PR that touches the UI (`walkthrough` skill, [ADR-0059](../adr/0059-visual-walkthroughs.md))** | A recorded walkthrough of the change, before and after, plus the journeys it touches; 1 reviewer agent judging by [`docs/ux-review.md`](../ux-review.md) | Show a person, and a reviewer without the code, what the change does on the screens, rare states included |
| **3. Pre-Deploy at `HEAD` (`/verify-dossiers`, `dossiers.yml`)** | One new recording of all UI changes in the release together + parallel GitHub Actions matrix (`scripts/dossier/registry.ts`) + 1 fresh-eyes multimodal auditor subagent per domain | Full-seam frequent visual journeys (UI -> `firestore.rules` -> Functions -> rendered Storage PDFs -> `EMAIL_CONTRACT` cards) audited in black-box mode before `deploy.sh` |
| **4. Post-Staging Deploy (`/smoke-staging`)** | Agent walking live `oww-maco-staging` via `machine-auth-operations/smoke/RUNBOOK.md` | Live cloud & third-party seams emulators cannot prove (real Resend delivery, live Wallee space config, Firestore indexes, IAM/secrets, latency) |

## Domains

| File | Prefix | Scope |
| :--- | :--- | :--- |
| [billing.md](billing.md) | `BIL` | Checkout settlement, payment methods (incl. Wallee terminal & online), bills & PDFs, monthly `Sammelrechnung`, corrections, payment booking, financial retention |
