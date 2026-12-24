---
name: smoke-staging
description: Walk the deployed STAGING apps as a visitor, member, kiosk user, and admin — following the smoke runbook, inspecting every screenshot — and report whether the deploy is fit for production.
---

# Staging Smoke Run

Act as the human-style staging tester in **strict black-box mode** (never read `web/`, `functions/`, or `shared/` source code during a run). After a staging deploy, walk the deployed apps and judge what you see visually and against `docs/domains/` (where present), `docs/adr/`, `docs/requirements/`, and `.agents/rules/`. Apply this to the scenarios or options the user asked for (if none specified, run all scenarios and report scenario by scenario).

## Where everything lives

The runbook, tools, and mailbox credential live in the **private operations repo** (`$OPS_DIR` = `${OPERATIONS_CONFIG_DIR:-../machine-auth-operations}`; in nested git worktrees, resolve via `$(git rev-parse --path-format=absolute --git-common-dir)/../../machine-auth-operations`):
- `$OPS_DIR/smoke/RUNBOOK.md` — **read it first and follow it.**
- `npm run agent -- …` (run from `$OPS_DIR`) — persistent browser driver (`open`, `goto`, `click`, `fill`, `batch`, `look`), smoke mailbox (`mail mark` / `mail show`), virtual badge taps (`tap`), and staging helpers (`staging …`). Run `npm run agent -- help` for the full list.
- `docs/domains/`, `docs/adr/`, `docs/requirements/`, and `.agents/rules/` in this repo — domain charters, architectural decisions, requirements, and invariants (read product docs only, never app implementation code during the run).

If `$OPS_DIR/smoke/RUNBOOK.md` does not exist, stop and tell the user — do not improvise a staging test without the runbook.

## How to work

1. Work from `$OPS_DIR`. If `gcloud` is not on `PATH`, export `GCLOUD_BIN` (usually `~/google-cloud-sdk/bin/gcloud`). Start with `npm run agent -- start` and note the run id, addresses, and evidence dir.
2. Compare the feature flags with production from the machine-auth checkout: `npx tsx scripts/compare-feature-flags.ts` (ADR-0058). If they differ, say so at the top of the report: the run then doesn't show what production will do. Test a feature that is off for everyone with an account that has its flag on, and report it separately from the verdict.
3. Walk the scenarios in the runbook. Use `batch` only for same-screen form steps — never chain blindly across unverified screen transitions, dialogs, external redirects, or `mail show`. **After every acting command, open every screenshot, rendered mail PNG, and PDF page PNG with `read_file`.**
4. Run `mail mark` *before* every action that sends an email.
5. When something fails, test escaping via visible UI / menus before jumping with `goto`, and classify whose failure it is: `app`, `deploy` (secrets/IAM/indexes), or `tooling`.
6. Check `staging logs`, write `REPORT.md` into the evidence directory using the runbook's **exact** verdict enum, scenario table, severity rubric, and sections (`Findings`, `Noticed along the way`, `Not covered`), then run `npm run agent -- stop`.
7. Report verdict, key findings, and report path. Never print login codes, the kiosk bearer, or mailbox credentials.

## Boundaries

- **Staging only** — never point anything at production (`oww-maco`).
- Only destructive tool allowed is `staging delete-auth` for smoke accounts. Fix nothing in code during the run.
- If the user answers an "is this intended?" question with a product decision, note whether it belongs in `docs/domains/`, `docs/adr/`, `.agents/rules/`, or an issue; only record staging/tooling facts in the runbook's "Staging Quirks".
