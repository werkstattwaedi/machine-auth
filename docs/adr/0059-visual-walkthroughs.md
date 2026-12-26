# ADR-0059: Visual Walkthroughs of UI Changes

**Status:** Accepted

**Date:** 2026-12-26

**Applies to:** `scripts/walkthrough/`, `scripts/run-walkthrough.ts`, `scripts/walkthrough-page.ts`, `scripts/check-walkthrough.ts`, `scripts/release-walkthroughs.ts`, `docs/ux-review.md`, the `walkthrough` skill, the `walkthrough-reviewer` agent, `/verify-dossiers`

## Context

Agents write most changes, and a person decides whether they are good. For the UI that means seeing it, and nothing showed it:

- The journeys of the domain charters (`docs/domains/`) are recorded before a deploy only, and only show the frequent flows. A change to a rare state, such as a payment that is approved while the money is still on its way, appears in none of them.
- Screenshot tests show that something changed, not whether it makes sense to the person in front of it.

## Decision

1. **Every pull request that changes what people see carries a walkthrough**: a `## Walkthrough` section with who, the setup and the steps in words, and a recording. A flow is a video with one clip per step, before and after the change; something static is screenshots, however many steps lead there. It also names the domain journeys the change touches, and those are run too. A check requires the section or a reason for having none.
2. **Words are kept, scripts are not.** The script that plays the steps is written for the occasion and thrown away. Steps in words still make sense after the next redesign; selectors don't.
3. **A separate agent reviews the recording** without the code or a word about the change, with the screens before and after, against `docs/ux-review.md`. It blocks only for what that file lists and only for problems the change brought in. A person's comment that holds for other screens becomes a rule there.
4. **The merge doesn't wait for a person.** They can look before or after it.
5. **Walkthroughs don't accumulate.** At a release, `/verify-dossiers` collects the words of all pull requests since the last deploy, plans one new recording of all changes together at `HEAD`, and then runs all domain journeys.
6. **Only made-up data is recorded**, from the emulators or the smoke accounts on staging. The repository is public.

7. **The workqueue keeps its captures.** Its workers already publish stills before and after (`scripts/wq-capture.sh`); these fill the section, with the steps in words, and no agent reviews them. The release recording shows those changes too.

## Consequences

**Pros:**
- A change can be judged in a minute, from a phone.
- The release recording shows how the changes work together, which no single pull request can.

**Cons:**
- Writing the script and recording both versions takes an agent some minutes per change.
- The recordings run against the emulators: the payment provider's page is a stand-in, and mails are not shown.

**Tradeoffs:**
- *Scripts in the repository*, played again at each release: they break with every UI change, and keeping them green would be a second e2e suite.
- *A hosted visual review service* (Chromatic, Percy and the like): compares pictures of components or pages, but doesn't tell the story of a person.
- *Playwright's own video:* one low-resolution file without captions, and nothing that marks a tap. The recorder takes the same screencast frames and puts the video together itself.
- *A person's approval as a gate:* would hold up every merge for one person.
