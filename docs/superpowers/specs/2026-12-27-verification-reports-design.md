# One light design for the verification reports

Status: approved by Mike, 2026-12-27.

## Why

The reports of ADR-0059 are how a person decides whether something can ship. Today they are three
designs (dark release report, dark multi-domain index, teal walkthrough page) plus pages agents
design by hand. They bury the verdict, leave out facts the reviewer recorded, and show a green
"property suite" badge even when no test ran.

## Goals

- One light look: white, OWW teal and gold used sparingly, serif headings. No dark mode.
- One order for both reports: verdict and counts, 1 needs your attention, 2 what changed,
  3 routine journeys (release only), 4 not covered, details.
- The reader mainly looks at what changed and what was flagged. Routine journeys are folded to one
  line with their result; one with a remark starts open.
- Status is never invented. "Not reviewed", "Tests not run" and "for another commit" are said
  plainly; green appears only for a real result at the reported commit.
- Findings stand beside the screenshot they are about.
- Screens first, then PDF pages, then the email, once.
- The PR page says who is doing what, and has the verdict at the top.
- PR descriptions get the same order and the light email card.
- Agents use this template and never design a report page themselves.

## Non-goals

The recorder, the reviewer's rules, the PR check and the staging smoke report stay as they are.
Reports stay offline: no external fonts, styles or scripts.

## Approaches

1. **Recolour the existing pages.** Smallest, but keeps three layouts that drift apart.
2. **One shared template, both reports built from it.** Picked: one place for look and order.
3. **A small React app.** More than a static page needs, and it would add a build.

## Decisions left to the builder, taken

- The separate page per domain goes; all domains are in the one release report.
- Test results come from a file written by the command that ran them (`npm run dossier:invariants`).
- `verified-head.json` is written only when the report is complete, and says what the report says.
- A changed PR that is not recorded needs a reason in `.dossier/left-out.json`.
