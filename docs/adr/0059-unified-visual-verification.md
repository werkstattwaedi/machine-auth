# ADR-0059: Unified Visual and Full-Seam Verification

**Status:** Accepted

**Date:** 2026-12-26

## Context

Agents author most changes in this repository, and a human decides whether the result is right to ship. For web UIs, the Electron kiosk renderer, multi-page invoice/receipt PDFs, and transactional emails, code diffs and pixel snapshots alone are not enough—and our visual verification tooling had fragmented into four separate stacks:

1. **Un-gated `*.dossier.ts` selector suites rot:** Full-seam pre-deploy Playwright scripts (`*.dossier.ts` + `dossiers.yml`) were too heavy to run on every PR in CI. Because they were not gated on PRs, legitimate UI copy or layout changes silently broke their brittle selectors between releases, turning pre-deploy verification into script maintenance.
2. **Fragmented browser drivers and rubrics:** `/workqueue` and `/design-session` used `scripts/wq-capture.sh` (`*.capture.ts`), PR walkthrough prototypes used `*.walkthrough.ts`, pre-deploy verification used `*.dossier.ts` + `run-dossier-leg.ts`, and post-deploy staging smoke used `machine-auth-operations/smoke/agent/driver.ts`. Each maintained its own browser helpers, port wiring, screenshot/PDF pipeline, and review instructions.
3. **Throwaway dual-version scripts break on flow changes:** Writing a single Playwright script that plays against both `before` and `after` checkouts turns into fragile conditional branching whenever a PR adds, removes, or reorders screens or dialogs.
4. **Pixel diffs don't judge UX or rare states:** Every-PR Playwright `toHaveScreenshot()` baselines catch unintended CSS/layout drift, and `fast-check` property suites prove state-machine invariants, but neither shows whether an unfamiliar or rare flow (such as an online payment authorized while capture is still pending, or page 2 of a revised Swiss QR-Rechnung) makes sense to a human user.

## Decision

1. **Two-tier split between deterministic PR CI and prose-driven agentic verification:**
   - **Every PR in CI (`test.yml`):** Deterministic, fast, scripted suites stay mandatory—headless `fast-check` stateful invariant suites (`*-invariants.property.test.ts`) and Playwright visual regression specs (`*.spec.ts` with `toHaveScreenshot()`).
   - **Human & agent visual/full-seam judgment:** PR walkthroughs (`walkthrough` skill), `/workqueue`, `/design-session`, pre-deploy `/verify-dossiers`, and post-deploy `/smoke-staging` share **one interactive browser and seam driver** (`scripts/verify/`, sharing `scripts/verify/browser-core.ts` with `machine-auth-operations/smoke/agent/driver.ts`) driven directly by agents from prose intent—zero un-gated selector suites to rot.

2. **Offscreen freeze-between-commands `Recorder` and full-seam deliverables:**
   - `scripts/verify/recorder.ts` composites clean PNG stills, tap rings, captions, and speed badges on an offscreen `<canvas>` and encodes both VP9 `.webm` and RFC 9649 animated `.webp` step clips + full videos.
   - Whenever the `npm run verify` HTTP daemon is idle between CLI calls while the driving agent thinks, the timeline freezes (`speed = Infinity`), automatically cutting 100% of LLM pauses out of recorded videos.
   - `verify seam bill <billId>` pulls the real generated PDF from the Storage emulator, renders **all pages** (`-p1.png`, `-p2.png`, …) to PNG, and renders the `EMAIL_CONTRACT` transactional email preview card alongside UI stills.
   - Each daemon session acquires an isolated `PORT_BLOCK` (`scripts/port-block.ts`) with dynamic per-block Vite ports and temporary detached worktrees for `--ref <git-ref>` `before` recordings, mutating zero tracked files.

3. **PR `## Walkthrough` contract gated by `walkthrough.yml`:**
   - Every PR touching web UI (`web/apps/*/src/**`, `web/modules/**`), `checkout-kiosk/renderer/**`, PDF builders (`functions/src/**/*_pdf.ts`), or `shared/src/email-contract.ts` must carry either `Walkthrough: none — <why>` or a `## Walkthrough` section containing `**Who:**`, numbered prose steps, `**Domain journeys:** <IDs or none>`, and published media (`npm run verify:publish` / `scripts/wq-media.ts`: uploading via `gh --attach` to GitHub `user-attachments` for native inline `<video>` players on desktop and mobile when user OAuth is active, or falling back to `workqueue-media` with inline animated `.webp` under GitHub App installation tokens) or `**Not recorded:** <why>`.
   - `.github/workflows/walkthrough.yml` runs `node scripts/check-walkthrough.ts` (Node 24 native type-stripping, zero `npm install` in CI). Prose stays in the PR; temporary `.verify/` artifacts are discarded after publishing.

4. **One unified black-box `visual-reviewer` subagent:**
   - `.agents/agents/visual-reviewer.md` (and `.claude/agents/visual-reviewer.md`) operates in strict black-box mode: it reads **only** the target recording/dossier folder, [`docs/ux-review.md`](../ux-review.md), and any touched [`docs/domains/<domain>.md`](../domains/README.md) charters—never application source code, git diffs, or PR threads.
   - It opens 100% of captured UI stills, multi-page PDF PNGs (`-p2.png`), and `EMAIL_CONTRACT` mail cards, tags every finding with `isNew`, and blocks (`NOT OK`) only on `isNew` `[blocker]` or `[major]` defects.
   - Used across interactive PR walkthroughs, `/workqueue` Phase 4c (whenever a workqueue PR includes UI captures), and pre-deploy `/verify-dossiers`, with the same rubric mirrored in `/smoke-staging`.

5. **Agentic pre-deploy `/verify-dossiers` (Step 0 combined release walkthrough + domain journeys):**
   - **Step 0 — Combined release walkthrough at `HEAD`:** Runs `npm run walkthrough:release` (`scripts/release-walkthroughs.ts`) to list every UI PR merged since the target environment's last deploy tag (`needsReleaseWalk` — naming a domain journey such as `BIL-J4` provides charter context and does *not* exempt a PR from being walked), plans 1–3 combined flows showing all user-visible changes of the release together as they exist now at `HEAD` (omitting superseded states and including user-visible UI PRs missing a walkthrough), records them into `.dossier/changes/` with `--prs` per step, and has a fresh `visual-reviewer` audit `.dossier/changes/` (grading problems already live before this release as `isNew: false` remarks rather than blockers).
   - **Headless invariants + parallel domain journeys:** Runs headless `fast-check` domain invariants, spawns **1 parallel driver subagent per domain** (`DOSSIER_DOMAINS` in `scripts/dossier/registry.ts`) to walk every prose journey in `docs/domains/<domainId>.md` via `npm run verify`, and spawns **1 parallel fresh-eyes `visual-reviewer` subagent per domain** to audit 100% of screens, PDF pages, and mail cards and write `.dossier/<domainId>/verdict.json`.
   - Compiles offline-safe `.dossier/release-dossier.html` (verdict and findings first, then Step 0, then the domain journeys; see 6) and writes `.dossier/verified-head.json`, which `scripts/deploy/deploy-preflight.ts` checks as a pre-deploy preflight check/advisory.

6. **One design for every report (2026-12-27):** the PR walkthrough page, the release report and the email card share `scripts/verify/report-theme.ts` and `report-parts.ts`: always light, and always in the order verdict, needs your attention, what changed, routine journeys (release only), not covered, details. The reader looks mainly at what changed and what was flagged, so journeys that are fine are folded. A report claims only what a file at that commit proves: a missing or outdated recording, review or test run (`npm run dossier:invariants` → `.dossier/invariants.json`) makes it "Not complete". Agents never design report pages by hand; they came out different every time.

## Consequences

**Pros:**
- Eliminates un-gated `*.dossier.ts`, `*.capture.ts`, and `*.walkthrough.ts` selector scripts that break across UI evolutions; prose intent in `docs/domains/*.md` and PR `## Walkthrough` sections survives redesigns naturally.
- `before` and `after` flows are walked independently from prose intent against `--ref` and `HEAD`, so flow changes never require dual-version selector hacks.
- Reviewers can inspect any UI, PDF, or email change in under a minute from a phone via GitHub `user-attachments` / `workqueue-media` visuals and offline HTML dossiers, backed by a fresh-eyes black-box multimodal audit before merge and before deploy.
- One shared browser core (`scripts/verify/browser-core.ts`) powers both local emulator verification (`npm run verify`) and live post-deploy staging smoke (`npm run agent` in `machine-auth-operations`).

**Cons:**
- Driving `before` and `after` interactively and running `visual-reviewer` adds several minutes of agent wall-clock time to UI-touching PRs and pre-deploy `/verify-dossiers` runs.
- Emulator recordings stub external hosted pages (such as Wallee's hosted payment UI) and render `EMAIL_CONTRACT` cards rather than real SMTP/Resend delivery; `/smoke-staging` remains mandatory after deploying to staging.

**Tradeoffs:**
- *Committed full-seam Playwright journey scripts (`*.dossier.ts`):* Rejected because running them on every PR makes CI slow and brittle, while running them only pre-deploy guarantees selector rot.
- *Hosted visual diff SaaS (Chromatic, Percy):* Rejected because component/page pixel diffs neither verify multi-page Swiss QR-bill PDFs and `EMAIL_CONTRACT` payloads nor evaluate end-to-end human comprehension against `docs/ux-review.md` and `docs/domains/*.md`.
- *Raw Playwright `recordVideo`:* Rejected because raw screencasts include multi-second LLM thinking pauses, lack step captions and tap indicators, and omit rendered PDF pages and email previews.
- *Blocking PR merge on synchronous human visual sign-off:* Rejected so autonomous and interactive velocity stays high; `visual-reviewer` catches objective UX/charter regressions pre-merge, humans can review PR walkthroughs asynchronously, and `/verify-dossiers` audits the full release before production/staging deploys (checked as a pre-deploy preflight advisory by `deploy-preflight.ts`).
