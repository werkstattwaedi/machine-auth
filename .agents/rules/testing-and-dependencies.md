---
trigger: model_decision
description: "Pre-commit and CI test suites, port-block broker, Firebase emulator gotchas, Playwright visual regression screenshots, staging smoke runs, and npm dependency maintenance exceptions (web/, functions/, shared/, checkout-kiosk/, scripts/, firestore/)."
---

# Testing & Dependency Maintenance

Companion to root `AGENTS.md` (split out so each rule file stays comfortably under 24 KB). Imported by `CLAUDE.md` via `@`.

## Testing

**The pre-commit hook** builds and unit-tests only the suites the staged files touch (`scripts/precommit-select.ts`; `test:hook:web` / `test:hook:functions`) — no emulators, no e2e. **CI** runs the full suite below plus the e2e matrix on every PR; run it locally when iterating on rules or integration-tested code:

```bash
npm run test:precommit   # Builds + tests the web apps and functions
```

This runs: web build (TypeScript + Vite for checkout & admin) → web unit tests → web integration tests (emulator auto-started) → functions build + unit + integration tests (emulator auto-started).

**Port-block broker (automatic):** `test:web:integration`, `test:web:e2e`,
and `functions test:integration` automatically wrap their emulator launch
in `scripts/port-block.ts`. The broker:

1. **Regenerates `.env` files** (`npx tsx scripts/generate-env.ts`) before
   anything else, *if* the operations repo is cloned as a sibling.
   Without this, a stale `.env` (new param in the operations config
   not yet in `functions/.env.local`) makes Firebase prompt
   interactively during emulator startup and the test hangs forever.
   On CI runners that don't have the operations repo cloned, the
   broker prints a skip notice and proceeds — env files are expected
   to be materialized by the workflow itself. Nested broker
   invocations also skip this step.
2. Acquires the lowest-numbered free CI block (5 blocks of +10000),
   generates an offset `firebase.runtime.<block>.json`, sets emulator
   port env vars, and execs the test runner.

Concurrent test runs (parallel CI / multiple agent worktrees) get
distinct port blocks and do **not** collide. If all 5 blocks are held
the broker exits with code `75` (EX_TEMPFAIL) so the caller can retry.
Manual `npm run dev` is unaffected — the broker only fronts test paths.
See [`docs/port-blocks.md`](../../docs/port-blocks.md).

To wrap any other `firebase emulators:exec` invocation in the broker
manually, prefix with `npm run block --`. The broker is nesting-safe:
if `PORT_BLOCK` is already set in the env, it re-uses the parent's
block instead of acquiring another.

```bash
# Web unit tests only (Vitest, no emulator needed)
cd web && npm test

# Web integration tests (Firestore security rules, emulator auto-started)
npm run test:web:integration

# Web E2E tests (Playwright, emulators auto-started for Firestore+Auth+Functions)
npm run test:web:e2e

# Functions tests (unit + integration; Firestore+Auth+Storage emulators
# auto-started — PDF paths are exercised against real Storage)
cd functions && npm test

# All unit tests (web + functions, no emulators)
npm run test:all
```

**Screenshot tests (Playwright visual regression):**

E2E tests use `toHaveScreenshot()` for pixel-level layout regression detection. Tests run at **two viewports** automatically: desktop (`chromium`, 1280×720) and mobile (`mobile-chrome`, 375×812 with touch). Reference snapshots are stored in `web/apps/checkout/e2e/*.spec.ts-snapshots/` and checked into git — both `*-chromium-linux.png` and `*-mobile-chrome-linux.png` baselines.

```bash
# Update all e2e snapshots after intentional UI changes (run from repo root):
npm run test:web:e2e:update-snapshots

# Or update specific specs only:
npm run block -- bash -c 'scripts/emulator-exec.sh --config "$FIREBASE_E2E_CONFIG" \
  --only firestore,auth,functions \
  "cd web/apps/checkout && npx playwright test checkin-screenshots checkout-screenshots --update-snapshots"'
```

New screenshot tests automatically run at both viewports — no extra configuration needed.

**Domain charters, UI walkthroughs & pre-deploy dossiers (`docs/domains/`, `docs/ux-review.md`, ADR-0059):**
- **Every PR (`test.yml`):** Headless `fast-check` stateful property suites (`functions/test/integration/*-invariants.property.test.ts`) run inside `mocha:integration` (~4s per domain), asserting every domain charter's Hard Invariants (`*-INV-*`) across randomized multi-actor sequences alongside Playwright `*.spec.ts` `toHaveScreenshot()` baselines.
- **Every UI / kiosk / PDF / mail PR (`walkthrough` skill, `.github/workflows/walkthrough.yml`):** Every PR touching web UI, `checkout-kiosk/renderer/`, `functions/src/**/*_pdf.ts`, or `shared/src/email-contract.ts` carries a `## Walkthrough` section (`**Who:**`, prose steps, `**Domain journeys:** <IDs or none>`, and media published via `npm run verify:publish` / `scripts/wq-media.ts`) or `Walkthrough: none — <why>`. Agents drive `after` and `before` (`--ref`) interactively from prose via `npm run verify` (zero throwaway selector scripts!) and have the black-box `visual-reviewer` subagent audit 100% of stills, multi-page PDFs (`-p2.png`), and `EMAIL_CONTRACT` cards against `docs/ux-review.md` and `docs/domains/*.md`.
- **Pre-deploy at `HEAD` (`/verify-dossiers`):** Run `/verify-dossiers` at `HEAD` before `scripts/deploy/deploy.sh`. Step 0 runs `npm run walkthrough:release` and records one combined walkthrough at `HEAD` (`.dossier/changes/`, with `--prs` per step, shown before the journeys in `release-dossier.html`) of all user-visible UI changes in the release (naming a domain journey does not exempt a PR), audited by `visual-reviewer` (treating pre-existing live issues as remarks). It then runs headless `fast-check` invariants (`npm run dossier:invariants`), spawns 1 parallel `npm run verify` driver subagent + 1 fresh-eyes black-box `visual-reviewer` subagent per domain (`scripts/dossier/registry.ts`, each isolated in its own `PORT_BLOCK`), and compiles `.dossier/release-dossier.html` + `.dossier/verified-head.json`.
- **Report pages** (`npm run verify:page`, `npm run dossier:compile`) share one light design and order in `scripts/verify/report-theme.ts` + `report-parts.ts`; never write a report page by hand, and never let one claim a result no file proves.

**Staging smoke run (agent, by choice):** the emulator cannot show missing indexes, races hidden by instant commits, IAM/secrets/origin config, wrong-project bundles or real mail delivery — each has shipped a bug past the full suite — and no scripted check anticipates an uninvited dialog or an invoice without a recipient. So the smoke test is an **agent walking the deployed staging apps and judging what it sees**: `/smoke-staging` (or the `smoke-staging` skill) follows `../machine-auth-operations/smoke/RUNBOOK.md` (private ops repo — it carries the smoke mailbox's credential) through a persistent browser driver (`npm run agent -- …`, sharing `scripts/verify/browser-core.ts` per ADR-0059), opens every screenshot, the rendered mails and the invoice PDF pages, and writes a report with a verdict. There is deliberately **no scripted smoke suite** — add scenarios to the runbook as *intent* ("who you are, what you try to get done, what good looks like"), never as selectors. Staging-only test hooks back it: `mintTestTap` (virtual badge taps) and `uploadTestUsage` (a machine session through the real usage handler). When a human answers one of its "is this intended?" questions, a product answer updates `docs/ux-review.md`, `docs/domains/`, `docs/adr/` / `docs/requirements/` (or opens an issue); only staging/tooling facts go into the runbook's "Known facts". The agent judges the screens against `docs/ux-review.md`, `docs/domains/`, `docs/adr/` and `docs/requirements/`.

**Do not write tests that string-match UI copy to lock in product rules:** unit/integration tests cover logic and invariants; Playwright screenshot and journey tests cover layout and flows.

**Test locations:**
- `web/apps/checkout/src/**/*.test.{ts,tsx}` — Checkout unit tests (Vitest)
- `web/apps/admin/src/**/*.test.{ts,tsx}` — Admin unit tests (Vitest)
- `web/apps/mcp/src/**/*.test.{ts,tsx}`, `web/apps/mcp/e2e/` — MCP app unit and e2e tests (ADR-0055; e2e on the built app, desktop only)
- `web/modules/**/*.test.{ts,tsx}` — Shared module unit tests (Vitest)
- `web/modules/**/*.integration.test.ts` — Firestore security rules tests (Vitest + emulator)
- `web/apps/checkout/e2e/*.spec.ts` — E2E browser tests (Playwright + emulators)
- `web/apps/checkout/e2e/*.spec.ts-snapshots/` — Screenshot baselines for visual regression tests
- `functions/src/**/*.test.ts` — Functions unit tests (Mocha)
- `functions/test/integration/` — Functions integration tests (Mocha + emulator)

**The Firestore emulator does not enforce indexes.** A `collectionGroup(...)` query needs a `COLLECTION_GROUP`-scope entry in `firestore/firestore.indexes.json` `fieldOverrides` (pattern: `items.tokenId`, `invites.email`) or it throws `FAILED_PRECONDITION` on real projects — while passing every emulator-backed test. When adding a collection-group query, add the fieldOverride in the same PR and deploy with `firebase deploy --only firestore:indexes` to both projects. (This shipped a broken pending-invites banner past the full test suite in July 2026.)

**The Firestore emulator commits too fast to surface create-then-listen races.** A rule that `get()`s a parent doc (e.g. `checkouts/{id}/items` reads) is evaluated when a listener is *registered*, and the SDK's latency compensation surfaces a freshly-created parent to queries before the server has committed it. A listener opened off that local snapshot can reach the server first, get `permission-denied`, and — listener errors being terminal — stay dead until reload, while every write still lands. Locally the commit always wins, so the suite stays green. When a subcollection listener keys off a parent the same client just created, gate it on the create's promise (see `useCheckoutCreateLatch` in the checkout wizard context; staging incident 2026-09-02).

**Optimistic `serverTimestamp()` snapshots read `null` on real backends.** A client's just-written `serverTimestamp()` reads as `null` in the local optimistic snapshot (default `serverTimestamps: "none"`), while the emulator acknowledges fast enough that the intermediate snapshot is rarely seen. Any UI that latches on the first snapshot of a doc it just wrote (onboarding gates, profile-complete checks) must read with `docSnap.data({ serverTimestamps: "estimate" })` (see `web/modules/lib/auth.tsx`) or ignore `metadata.hasPendingWrites` snapshots.

**Local emulator & worktree gotchas:**
- **Fresh git worktrees** lack untracked `.env*` / `functions/.secret.local`, `functions/lib`, and their own root `node_modules` (a partial install lets Node walk up to the main checkout and load two copies of `@playwright/test`). Before running e2e/integration tests in a new worktree: copy env files (or run `generate-env`), run `npm install` at the worktree root, and run `npm --prefix functions run build`.
- **Never invoke bare `firebase emulators:exec` locally** — use `scripts/emulator-exec.sh` or the `npm run test:*` / `npm run block --` wrappers, which pin `--project oww-maco`. If `firebase use` points at `oww-maco-staging`, a bare run loads functions under the wrong project and callables 404. Also inspect the output log on suspiciously fast runs: `firebase emulators:exec` can exit `0` even when a port is already taken.
- **Emulator secrets with local `gcloud` credentials:** when `gcloud` auth is present, the Functions emulator resolves `defineSecret` params from live Secret Manager instead of `functions/.env.local` (breaking NFC e2e fixtures). Keep `functions/.secret.local` mirroring the test secrets for manual runs; under `npm run block --`, the broker rewrites `.secret.local` from `functions/.env.test` (`scripts/port-block-secrets.ts`).

**When adding a new owner-scoped Firestore collection,** add cross-user negative tests to `web/modules/test/cross-user-rules.integration.test.ts` (matrix: other-user read/write/delete, anon, tag-tap, admin carve-out). This file is the regression net for the B2 launch-readiness incident (cross-user `checkouts` read leak) — it must fail loudly if any owner-scoped rule is ever loosened.

## Dependency Maintenance

`npm audit` is not gated in CI, but Dependabot is active — so an unfixable
finding will keep resurfacing. Standing exceptions:

**`electron` 45+ (via `checkout-kiosk`) — stay on 44.x until `nan` supports Electron 45's V8.**
`nfc-pcsc` pulls in `@pokusew/pcsclite` which compiles against `nan`; `nan@2.30.0`
fails `electron-rebuild` on Electron 45 (`v8::Object::SetPrototypeV2` /
`AccessorNameSetterCallbackV2`). Keep `checkout-kiosk` on `44.x` until `nan`
ships V8 compatibility or `@pokusew/pcsclite` migrates off `nan`.

**Playwright bumps move the bundled Chromium**, which can invalidate the
`e2e/*.spec.ts-snapshots/` baselines. Regenerate them with the `update_snapshots`
`workflow_dispatch` on the Tests workflow and commit the per-shard artifacts —
never locally: baselines encode only the platform (`*-chromium-linux.png`), and
`web/apps/admin/playwright.config.ts` compares exactly, with none of the
`maxDiffPixelRatio: 0.01` tolerance the checkout config carries (issue #317).
Keep exactly one Playwright version in the tree — CI's `npx playwright install`
resolves `playwright` from the app dir independently of the `playwright-core`
that `@playwright/test` uses, so a split silently installs the wrong browser.

**After `npm audit fix`, run a plain `npm install` before committing the lock.**
`audit fix` writes the esbuild/rolldown platform binaries and `tsx` as
`"dev": true`, while `npm install`, Dependabot and every deploy (`deploy.sh`
runs `npm install`) write them as `devOptional` / no flag — committing the
audit-fix variant leaves a ~57-line flag-only diff after every deploy.
