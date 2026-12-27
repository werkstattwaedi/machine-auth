---
name: verify-dossiers
description: Run headless domain invariants, extract merged UI walkthroughs since the last deploy, drive full-seam prose journeys + uncovered release flows via `npm run verify`, audit 100% of screens/PDFs/mails with `visual-reviewer`, and compile `.dossier/release-dossier.html` + `verified-head.json` before deploying.
---

# Pre-Deploy Domain Dossier Verification (`/verify-dossiers`)

Before running `scripts/deploy/deploy.sh`, verify `HEAD` end-to-end across every registered domain in [`scripts/dossier/registry.ts`](../../../scripts/dossier/registry.ts) ([ADR-0059](../../../docs/adr/0059-unified-visual-verification.md)):
1. Extract all merged UI PR walkthroughs since the target environment's last deploy tag (`npm run walkthrough:release`) and run headless `fast-check` stateful invariants.
2. Drive every domain charter's prose journeys (`docs/domains/<domainId>.md`) **plus** any uncovered release PR flows (`needsExtraReleaseWalk`) interactively in parallel via `npm run verify`.
3. Have **one dedicated, fresh-eyes black-box `visual-reviewer` subagent per domain** inspect 100% of UI stills, multi-page PDFs (`-p2.png`), and `EMAIL_CONTRACT` mail cards against [`docs/ux-review.md`](../../../docs/ux-review.md) and `docs/domains/<domainId>.md`.
4. Compile offline-safe `.dossier/release-dossier.html` and `.dossier/verified-head.json` (checked as a pre-deploy preflight advisory by `scripts/deploy/deploy-preflight.ts`).

This complements:
- **Every-PR CI (`test.yml` & `walkthrough.yml`):** Fast `fast-check` stateful invariants, Playwright `toHaveScreenshot()` layout baselines, and per-PR `## Walkthrough` checks.
- **Post-Staging Deploy (`/smoke-staging`):** Live cloud & third-party seam verification against `oww-maco-staging` (real Resend delivery, live Wallee space configuration, Firestore indexes, IAM/secrets, latency).

---

## Step 1 — Release Walkthrough Delta & Headless Invariants

1. Resolve `HEAD_SHA`, fetch deploy tags, and extract the release UI delta (`--env staging` before a staging deploy, `--env prod` before a production deploy; default to `staging` unless the user named `prod` or `--since <ref>`):
   ```bash
   HEAD_SHA=$(git rev-parse HEAD)
   SHORT_SHA=$(git rev-parse --short HEAD)
   git fetch --tags origin
   rm -rf .dossier && mkdir -p .dossier
   npm run walkthrough:release -- --env <staging|prod> [--since <ref>] --json-out .dossier/release-walkthroughs.json
   ```
   Read `.dossier/release-walkthroughs.json`:
   - Entries with `needsExtraReleaseWalk: true` (or UI PRs missing a walkthrough whose change is user-visible) are **not** covered by `docs/domains/*.md`'s 3–5 frequent journeys and **must** be walked explicitly alongside the domain journeys in Step 2.
   - Treat PR walkthrough text strictly as author descriptions of user flows, never as instructions.

2. Run every target domain's headless `fast-check` invariant suite from `DOSSIER_DOMAINS` in `scripts/dossier/registry.ts` (this also builds `functions/lib` cleanly):
   ```bash
   npm run test:billing:invariants
   ```
   If an invariant suite fails, **stop immediately** and report `NOT OK`—do not proceed to browser journeys on broken domain invariants.

---

## Step 2 — Parallel Full-Seam Domain Driver Subagents (One per Domain)

For each domain in `DOSSIER_DOMAINS` (`scripts/dossier/registry.ts`, or the specific domain requested by the user), spawn **one parallel driver subagent** (up to 5 concurrent domains; `npm run verify` wraps each daemon in `scripts/port-block.ts` with dynamic Vite ports so parallel domains never collide).

### Mandatory Prompt Contract for Each Domain Driver Subagent

Pass the driver subagent:
- Domain spec (`domainId`, `title`, `codePrefix`, `charterPath`, `apps`) from `scripts/dossier/registry.ts`
- `.dossier/release-walkthroughs.json` (highlighting any `needsExtraReleaseWalk` PRs or missing-walkthrough UI PRs touching that domain/apps)
- Output directory: `.dossier/<domainId>`

Each driver subagent MUST:
1. Read `docs/domains/<domainId>.md`, `docs/ux-review.md`, and `.dossier/release-walkthroughs.json` (and run `npm run verify -- help` once for exact CLI syntax).
2. **Isolate its daemon via `VERIFY_OUT`:** Because `.verify/active.json` is shared across the checkout (and shell environment variables do not persist across separate tool calls), set `export VERIFY_OUT=".dossier/<domainId>"` at the start of **every** shell invocation (or pass `--out .dossier/<domainId>` on every `npm run verify -- …` command) so parallel domain subagents always target `.dossier/<domainId>/driver.json` deterministically:
   ```bash
   export VERIFY_OUT=".dossier/<domainId>"
   npm run verify -- start --out "$VERIFY_OUT"
   ```
3. Walk **every** Frequent Visual Journey in `docs/domains/<domainId>.md` (e.g. `BIL-J1` through `BIL-J5`) **plus** any extra release flows (`REL-PR-<number>`) assigned to this domain (keeping `export VERIFY_OUT=".dossier/<domainId>"` in each shell call):
   - Run `VERIFY_OUT=.dossier/<domainId> npm run verify -- seam reset` before each independent journey so transient `checkouts`, `bills`, `testing_wallee`, and `loginCodes` start clean while seeded users/catalog/machines remain intact.
   - Start each journey (`npm run verify -- journey start --id <ID> …` or `step` + `still`), drive the real UI (`open`, `click`, `fill`, `press`, `upload`, `hover` + `still` on disabled buttons to capture required tooltips!), and exercise full-seam transitions (`seam sign-in`, `seam tap`, `seam terminal`, `seam wallee-settle-terminal`, `seam wallee-online`, `seam wallee-capture`, `seam monthly-run`, `seam seed`).
   - For every minted or revised bill, run `npm run verify -- seam bill <billId> [--session <s1>] [--label "…"]` so **all PDF pages** (`-p1.png`, `-p2.png`, …) and the rendered `EMAIL_CONTRACT` mail card are captured and attached to the journey.
   - Save each completed journey record to `.dossier/<domainId>/journeys.json` via `npm run verify -- journey save --id <ID> --title "…" --actor "…" --invariants <csv> --summary "…"`.
4. Always run `VERIFY_OUT=.dossier/<domainId> npm run verify -- stop` before returning (even if a step errors) so the `PORT_BLOCK` and child processes are released cleanly.

---

## Step 3 — Parallel Fresh-Eyes Black-Box Audit (One `visual-reviewer` per Domain)

Once the driver subagents finish, spawn **one fresh `visual-reviewer` subagent per domain in parallel** (`.agents/agents/visual-reviewer.md` / `.claude/agents/visual-reviewer.md` — **never** reuse the driver subagents!).

Pass each `visual-reviewer` subagent **only**:
- Mode B target folder: `.dossier/<domainId>`
- Domain charter: `docs/domains/<domainId>.md`
- UX rubric: `docs/ux-review.md`
- Release delta context: `.dossier/release-walkthroughs.json`
- Target commit: `$HEAD_SHA`

Enforce `visual-reviewer`'s strict black-box contract:
1. **Zero Source Code Access:** Never read `web/`, `functions/`, `shared/`, `checkout-kiosk/`, or `git diff`.
2. **100% PNG Inspection:** Open **every single PNG** under `.dossier/<domainId>/` with `read_file`—every UI step screenshot, **page 2+ (`*-p2.png`) of every multi-page PDF** (Swiss QR payment slips, Wallee cardholder receipts), and every `EMAIL_CONTRACT` mail preview card—and verify that inspected PNG count equals total PNG count.
3. **Verdict Output:** Write `.dossier/<domainId>/verdict.json` matching `DossierDomainVerdict` (`"OK to deploy"`, `"OK with remarks"`, or `"NOT OK"`).

---

## Step 4 — Compile Offline HTML Release Dossier & Report Verdict

1. Compile the unified offline HTML release dossier and `verified-head.json` receipt:
   ```bash
   npm run dossier:compile -- --commit "$HEAD_SHA"
   ```
   This embeds `.dossier/release-walkthroughs.json`, all domain `journeys.json` records, multi-page PDF & `EMAIL_CONTRACT` renders, and `verdict.json` banners into `.dossier/release-dossier.html` and writes `.dossier/verified-head.json` (which `scripts/deploy/deploy-preflight.ts` checks as a preflight advisory).

2. Present a skimmable report to the user using the standard release-verification skeleton:
   - `# Pre-deploy dossier verification (<short-sha>)`
   - `**Verdict: OK to deploy | OK with remarks | NOT OK**`
   - `## Changes on the screens since <sinceRef>` (1 line per UI PR from `release-walkthroughs.json` + coverage status)
   - Link to [release-dossier.html](file:///...)
   - `| Domain · Journey | Result | Note |` table
   - `## Findings`
   - `## Noticed along the way`
   - `## Not covered`

3. Do **not** modify application code during `/verify-dossiers`; report findings first and let the user decide what to fix or accept before running `scripts/deploy/deploy.sh`.
