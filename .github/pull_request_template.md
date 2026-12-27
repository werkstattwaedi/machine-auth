## Summary

<!-- What changed and why, 1–3 bullets. Closes #… -->

Deploy: <fill in>
<!-- One of:
       Deploy: none — <why nothing has to be run around the deploy>
       Deploy: docs/deploy/2026-10-20-<slug>.md
     A step is a migration: something that must happen before or after the
     deploy, in order, that scripts/deploy/deploy.sh does not do — a migration or
     backfill (with its dry run), a data gate, a mail-contract publish, a
     config parameter or secret required from now on, a console switch. The
     standard order (functions, rules, hosting) is not a step. If a fresh
     installation needs something too, update docs/deployment-checklist.md
     here as well. Name exactly the step files this PR adds. Checked by the
     Deploy line workflow; see docs/deploy/README.md. -->

## Walkthrough

<!-- Required when this PR changes what people see (web UI, kiosk renderer,
     PDFs, or email-contract.ts); otherwise replace the whole section with:
       Walkthrough: none — <why nothing looks different>
     Write prose intent, never selectors: /verify-dossiers walks all release UI
     changes together in Step 0 from these words at release time. See .agents/skills/walkthrough/SKILL.md. -->

**Review:** <verdict of `visual-reviewer`, then its remarks, if any>
**Who:** <the person and their device>
**Setup:** <what is already there>

1. <what they do, step by step>

**Domain journeys:** <e.g. BIL-J4, BIL-J5, or none>

<!-- Media published via `npm run verify:publish` (or attached images/videos, or
     `**Not recorded:** <why>`). Public repository — emulator/synthetic data only! -->

## Test plan

<!-- What you ran, and what covers the change. -->
