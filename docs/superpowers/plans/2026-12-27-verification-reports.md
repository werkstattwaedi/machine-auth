# Verification Reports Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Both visual verification reports share one light design, one order and honest status.

**Architecture:** `report-theme.ts` holds tokens, CSS and the page shell; `report-parts.ts` turns
verdicts, findings, steps, deliverables and journeys into HTML; `render-html.ts` keeps loading and
the two page builders; `compile-release-dossier.ts` keeps gating and calls the release builder.

**Tech Stack:** TypeScript run by tsx, node:test, static HTML.

**Spec:** `docs/superpowers/specs/2026-12-27-verification-reports-design.md`

## Global Constraints

- Offline: no external URL except links to github.com; no inline `onclick`.
- `color-scheme: light` only; no `prefers-color-scheme`, no `light-dark()`.
- All recorded text goes through `escapeHtml`. English chrome, `lang="en"`.

## Review Focus

- A finding whose `step` names no known file: shown without a picture, never dropped.
- A verdict for another commit: reported as not reviewed at this commit.
- `.dossier/changes` half recorded, or changes due but not recorded: says so, not "nothing changed".
- A registered domain without a recording: listed as not recorded.
- Hostile text in captions, findings and PR titles: escaped.

### Task 1: Theme, parts and the walkthrough page

**Files:** Create `scripts/verify/report-theme.ts`, `scripts/verify/report-parts.ts`; modify
`scripts/verify/render-html.ts`, `scripts/verify/deliverables.ts`; test `scripts/verify/render-html.test.ts`.

**Interfaces — produces:**
`escapeHtml(s)`, `REPORT_TOKENS_CSS`, `MAIL_CARD_CSS`, `renderReportPage({ title, body, script? })`;
`renderFindings(items: LocatedFinding[], opts)`, `renderDeliverable(d, src)`, `renderNotCovered(items)`,
`locateFinding(step, knownFiles)`.

- [x] Tests: no dark-mode CSS; verdict before "What changed" for stills and video; who and setup from
  `walkthrough.md`; "Not reviewed" without a verdict; a finding shows its screenshot; the email once.
- [x] See them fail, implement, see `npx tsx --test scripts/verify/*.test.ts` pass, commit.

### Task 2: The release report and test results

**Files:** Create `scripts/dossier/invariants.ts`; modify `render-html.ts`,
`scripts/compile-release-dossier.ts`, `scripts/verify/types.ts`, `package.json`;
test `scripts/dossier-registry.test.ts`.

**Interfaces — produces:** `InvariantResult { domainId, commit, passed, durationMs, finishedAt }` in
`.dossier/invariants.json`; `buildReleaseReportHtml(input: ReleaseReportInput): string`;
`npm run dossier:invariants`.

- [x] Tests: "Tests not run" without the file; failed tests give NOT OK and withhold the receipt; a
  stale verdict reads as not reviewed; journeys folded when OK and open on a remark; order of sections;
  a missing recording is named.
- [x] See them fail, implement, see `npm run test:scripts` pass, commit.

### Task 3: Instructions

**Files:** both skills, `docs/adr/0059-…`, `docs/domains/README.md`, `scripts/README.md`,
`.agents/rules/testing-and-dependencies.md`, the PR template.

- [x] Say which command makes the report, that no page is designed by hand, and that a PR's
  `## Walkthrough` starts with `**Review:**`. Commit.
- [x] Render both reports from the real recording, look at them at desktop and phone width.
