# Review instructions

What a reviewer checks in this repository beyond the usual hunt for bugs.
Conventions and invariants live in `AGENTS.md` and `.agents/rules/`; this file
only says what to do with them in a review.

## Look first for

- **Logic errors and races:** wrong conditions, missing awaits, state that
  advances after a failed write, listeners opened before their parent doc is
  committed.
- **Access:** Firestore rules or callables that let a person, a kiosk session
  or an anonymous client read or write more than before. A new owner-scoped
  collection needs cross-user negative tests.
- **Money:** a path that could charge twice, close a checkout without its bill,
  or settle a payment on a client's word.
- **What the emulator hides:** a collection-group query without its
  `fieldOverrides` entry, an optimistic `serverTimestamp()` read as `null`, a
  parameter or secret not wired through `scripts/generate-env.ts`.
- **Privacy:** personal data in logs, in MCP tool results or in this public
  repository; exposed secrets or keys.

## Also check

- **Documented decisions:** the change agrees with `docs/adr/` and
  `docs/requirements/`, or updates them. Name the ADR it deviates from.
- **Deploy steps (ADR-0049):** a change that needs a migration around the
  deploy, in order — a migration or backfill, a data gate, a mail-contract
  change (`shared/src/email-contract.ts`), a `defineString`/`defineSecret` that
  is required from now on, a console switch — comes with a
  `docs/deploy/YYYY-MM-DD-<slug>.md` step file (header `phase:`, prose that says
  how to check it worked). Flag a missing step file, or a `Deploy: none` (planned or in the PR
  description) that hides one. A step migrates
  a running environment; if a fresh installation needs the same thing,
  `docs/deployment-checklist.md` must say so in the same PR. The BigQuery schema
  and the standard order functions → rules → hosting are not steps.
- **Walkthrough (ADR-0059):** a change of what people see — web UI,
  `checkout-kiosk/renderer/`, PDF builders (`*_pdf.ts`),
  `shared/src/email-contract.ts`, and user-facing German copy in plain `.ts`
  files (`check-walkthrough.ts` does not match plain `.ts` files!) — comes with
  a `## Walkthrough` section whose prose steps and `**Domain journeys:**` cover
  what changed. Flag a missing walkthrough on `.ts` copy changes, or a
  `Walkthrough: none` (planned or in the PR description) that hides a visible
  change, just like `Deploy: none`. Judging the captured screens/PDFs/mails
  against `docs/ux-review.md` and `docs/domains/*.md` is `visual-reviewer`'s
  job, not yours.
- **Tests:** changed logic is covered. Flag tests that string-match UI copy to
  lock in a product rule; tests cover logic and layout.
- **Leftovers:** stale references after a rename or move, stale generated files,
  duplicated code, unclear names, comments that describe what changed instead
  of why.

## Reporting

- Give `file:line` and a concrete failure scenario for every bug. Without one,
  it is a question, not a finding.
- Don't report formatting, or anything the build or the type checker catches.
- Skip lockfiles, `*-snapshots/` images and generated files, unless they
  contradict their source.
