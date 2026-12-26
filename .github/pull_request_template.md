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

<!-- Only if people see a difference (UI or PDF); otherwise replace the
     section with one line: Walkthrough: none — <why nothing looks different>
     Words, not selectors: the release recording is made from them. How to
     record it: .agents/skills/walkthrough/SKILL.md. -->

**Who:** <the person and their device>
**Setup:** <what is already there>

1. <what they do, step by step>

**Domain journeys:** <e.g. BIL-J4, or none>

<!-- The recording: a link to the page, or the videos attached. Public
     repository, so only made-up data. Then what the reviewer found. -->

## Test plan

<!-- What you ran, and what covers the change. -->
