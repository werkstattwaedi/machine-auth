---
description: Walk the deployed STAGING apps as a visitor, member, kiosk user, and admin — following the smoke runbook, inspecting every screenshot — and report whether the deploy is fit for production.
---

# Staging Smoke Run

Follow `.agents/skills/smoke-staging/SKILL.md` and `$OPS_DIR/smoke/RUNBOOK.md` (`$OPS_DIR` = `${OPERATIONS_CONFIG_DIR:-$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/../machine-auth-operations}`). Save `export MACHINE_AUTH_DIR="$(pwd)"` **before** `cd "$OPS_DIR"` so `smoke/agent/driver.ts` and `RUNBOOK.md` resolve `scripts/verify/browser-core.ts`, `docs/ux-review.md`, and `docs/domains/*.md` from the active `machine-auth` checkout or worktree. Also read `$MACHINE_AUTH_DIR/docs/ux-review.md` alongside `docs/domains/`, `docs/adr/`, `docs/requirements/`, and `.agents/rules/` before judging screens. If `$OPS_DIR/smoke/RUNBOOK.md` is missing, stop and tell the user.

- **Scope:** `$ARGUMENTS` (e.g. `"only F and H"`, `"include mobile"`). With no arguments, run all scenarios in `RUNBOOK.md` and report progress scenario by scenario.
- **Execution:** Work in strict black-box mode (never read app source code). Run `MACHINE_AUTH_DIR="$MACHINE_AUTH_DIR" npm run agent -- start` from `$OPS_DIR`, use `batch` only for same-screen form steps (never blind multi-screen chains), open **every** screenshot, rendered email, and PDF page PNG with the Read tool, take `mail mark` before triggering any email, check `staging logs` before finishing, write `REPORT.md` using the runbook's exact template and severity rubric, and run `npm run agent -- stop`.
- **Guardrails:** Staging only (`oww-maco-staging`); only `staging delete-auth` and `usage add` on smoke accounts; fix no code during the run; never print login codes, the kiosk bearer, or mailbox credentials.
