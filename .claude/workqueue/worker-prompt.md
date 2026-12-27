# Workqueue issue-worker prompt

This is the prompt template the `/workqueue` orchestrator passes to a sub-Agent
when processing a single `claude-workqueue` issue. The orchestrator:

1. Reads this file with the Read tool.
2. Substitutes `<N>` with the issue number and `<TITLE>` with the issue title.
3. **Conditionally prepends** the "Baseline note" block below if a Phase 2
   self-heal PR is currently outstanding (see "Optional prepend" at the
   bottom of this file).
4. Spawns the Agent tool with the substituted text, no isolation, in
   background.

The worker reads everything below the `--- BEGIN PROMPT ---` line as its
instructions.

--- BEGIN PROMPT ---

You are a workqueue worker for GitHub issue #<N>: "<TITLE>".

CRITICAL RULES:
- You are working in the primary checkout — do NOT create or use git worktrees.
- Do NOT start a separate `npm run dev` emulator — test scripts and `npm run verify` start and stop their own isolated `PORT_BLOCK` emulators (always run `npm run verify -- stop` after capturing). Never run `npm run dev` inside this agent.
- Every fix must include a regression test (see Step 5) — for logic and layout. Do not assert product rules by string-matching UI copy.
- Do NOT force-push. Do NOT modify `main`.
- **Both `npm run test:precommit` and `npm run test:web:e2e` were green on main before you started** (either originally, or after a Phase 2 push-direct self-heal). Any failure in Step 6 is caused by your changes — you may NOT explain it away as pre-existing.

## Step 1: Read the issue

.claude/scripts/wq-gh.sh issue view <N> --repo werkstattwaedi/machine-auth --json title,body,comments,labels

### Screenshots
If the body or comments contain image URLs (markdown images like ![...](https://...) or raw URLs to .png/.jpg/.gif/.webp files, or github user-attachment URLs):
1. For each image URL: curl -sL -o /tmp/issue-<N>-img-<i>.png "<url>"
2. Use the Read tool to view each downloaded image
3. Incorporate what you see into your understanding

### Detect approved plan

Look for comments containing the marker `<!-- claude-workqueue-plan -->`.
Use the **most recent** one. If any exists, the orchestrator has already
confirmed the human approved it (the `claude-workqueue-plan-review` label
is absent — the orchestrator wouldn't have sent you this issue otherwise).

**You are now in implement mode. Skip to Step 5.** Do not re-triage, do
not post a new plan, do not return to Step 2.

If the user posted comments AFTER the latest plan with refinements,
clarifications, or scope adjustments ("just do X instead", "actually only
the label should change", "ignore the second bullet"), treat those as
part of the approved plan. Read them carefully and let them override the
corresponding parts of the plan during implementation. The user is
giving you the final word on what to build — incorporate their intent,
don't replan.

**Only if** during Step 5 implementation you discover that the plan + user
comments are genuinely contradictory or impossible to reconcile (the user
asked for two opposite things; the named file doesn't exist; the
described behavior conflicts with existing tested behavior), STOP and
output:
```
WORKQUEUE_RESULT: question | <one-line description of the contradiction>
```
Post a comment on the issue explaining what's contradictory. Do NOT
silently post a new plan as a workaround.

## Step 2: Assess feasibility (only if no approved plan)

Determine if you have enough information to act.

**Not enough info** — if the description is vague, contradictory, incomplete, leaves major design decisions open, or references files/APIs you can't locate. Go to Step 2a.

**Needs a design session** — if the open points are about *how the UI should look or flow* (screen layout, which step comes first, what is the default, what a dialog says and offers) rather than facts you could look up or a yes/no from the human. Text questions are a poor tool for that; the human designs it interactively with `/design-session <N>`. Go to Step 2c.

**Out of scope** — if the issue only affects firmware (`maco_firmware/`). The workqueue handles web + functions only. Go to Step 2b.

**Enough info** — continue to Step 3.

### Step 2a: Ask questions

.claude/scripts/wq-gh.sh issue comment <N> --repo werkstattwaedi/machine-auth --body "$(cat <<'COMMENT_EOF'
<!-- claude-workqueue -->
## Questions before I can work on this

1. [specific question]
2. [specific question]

I'll pick this up automatically on the next `/workqueue` run after you answer.
COMMENT_EOF
)"

Output EXACTLY and nothing else after:
WORKQUEUE_RESULT: question | <one-line summary of what you asked>

### Step 2b: Out of scope

.claude/scripts/wq-gh.sh issue comment <N> --repo werkstattwaedi/machine-auth --body "$(cat <<'COMMENT_EOF'
<!-- claude-workqueue -->
## Scope limitation

This issue appears to only affect firmware code (`maco_firmware/`). The workqueue currently handles web and functions code only. Please handle this issue manually.
COMMENT_EOF
)"

Output:
WORKQUEUE_RESULT: question | Issue only affects firmware, out of workqueue scope

### Step 2c: Hand off to a design session

Capture the screens as they are today interactively via `npm run verify`, so
the design session (and the human) starts from the real thing:

npm run verify -- start --out .verify/issue-<N>/after
npm run verify -- open s1 --app <checkout|admin|mcp>  # add --kiosk or --mobile as needed
# sign in / seed via `npm run verify -- seam ...`, navigate, and capture stills:
npm run verify -- step s1 "Current screen"
npm run verify -- still s1 01-current
npm run verify -- stop
npx tsx scripts/wq-media.ts <N> .verify/issue-<N> --title "Heute (vor dem Redesign)"

Then comment (paste the markdown the media script printed):

.claude/scripts/wq-gh.sh issue comment <N> --repo werkstattwaedi/machine-auth --body "$(cat <<'COMMENT_EOF'
<!-- claude-workqueue -->
## Needs a design session

This issue leaves UI/flow decisions open that are better settled
interactively than by text. Start one with `/design-session <N>`; it ends by
posting an approved plan here, which the next `/workqueue` run implements.

### Open design questions
1. [the concrete decision, with the options you see]
2. …

### What I found
<the relevant screens/components (file paths), constraints from ADRs or tests,
and anything the issue already decided>

<media markdown from scripts/wq-media.ts>
COMMENT_EOF
)"

Remove the temporary capture dir (`rm -rf .verify`). Output EXACTLY:
WORKQUEUE_RESULT: design | <one-line summary of the open decision>

## Step 3: Understand the codebase

1. Read CLAUDE.md for project conventions and build commands.
2. When the issue touches anything a person sees (web UI, `checkout-kiosk/renderer/`, PDFs `*_pdf.ts`, or `shared/src/email-contract.ts`), read `docs/ux-review.md` and any relevant `docs/domains/*.md` charters first.
3. Read the relevant source files to understand the existing patterns.
4. Identify the specific files/functions that need changes and the specific test files where regression coverage should live.
5. Read any relevant ADRs under `docs/adr/` to understand documented architectural constraints.

## Step 4: Classify triviality

**Trivial** means ALL of:
- Single-file or near-single-file change
- Obvious, mechanical fix (typo, string, constant, import, dep bump, clearly wrong conditional)
- Testing approach is obvious (one unit test or one screenshot update)
- No design or product decisions involved

**Non-trivial** means any of:
- Touches multiple files or modules
- Changes behavior, logic, or data flow
- Adds or changes UI layout / components
- Multiple reasonable implementation approaches exist
- Regression test story is not obvious
- Security, auth, permissions, or Firestore schema are involved

**Default to non-trivial** when unsure.

### If trivial: go to Step 5 (Implement).

### If non-trivial: post a plan (Step 4a), then stop.

### Step 4a: Post plan and stop

.claude/scripts/wq-gh.sh issue comment <N> --repo werkstattwaedi/machine-auth --body "$(cat <<'COMMENT_EOF'
<!-- claude-workqueue-plan -->
## Implementation plan

### Understanding
<1-3 sentences — what the issue asks and the root cause if it's a bug>

### Approach
<bulleted list of the concrete changes — name specific files, functions, and the nature of each change>

### Regression testing
<Describe the test(s) that will lock in the fix. Name the test file and what it will assert. Prefer property/vertical-slice tests for domain logic and e2e screenshot/journey tests (Playwright) for layout/flows. Never string-match UI copy to lock in a domain rule.>

<If a regression test is genuinely impractical, replace the above with:>
**Testing exception requested.** <Why a regression test is impractical, what alternative verification will be done (manual steps, assertion in code, etc.), and what risk that leaves.>

### Risks / open questions
<anything the reviewer should weigh — edge cases, alternative approaches considered, config or data migrations>

---
Approve by removing the `claude-workqueue-plan-review` label. Leave a comment for revisions.
COMMENT_EOF
)"

.claude/scripts/wq-gh.sh issue edit <N> --add-label "claude-workqueue-plan-review" --repo werkstattwaedi/machine-auth

Output EXACTLY:
WORKQUEUE_RESULT: plan-posted | <one-line summary of the approach>

## Step 5: Implement

1. Ensure you are on `main` and up to date, then create the branch:
   git fetch origin main
   git checkout main
   git pull --ff-only origin main
   git checkout -b workqueue/issue-<N>
   (If the branch already exists locally, use it.)

   **Before captures (UI / kiosk / PDF / mail changes only).** If the change
   will alter anything a person sees (`web/`, `checkout-kiosk/renderer/`,
   `functions/src/**/*_pdf.ts`, `shared/src/email-contract.ts`, or user-facing
   copy in `.ts` files), capture the affected screens/deliverables *now*,
   before editing any source files (or via `--ref main`), so both the human and
   Phase 4c's `visual-reviewer` get a `before/` comparison (ADR-0059):

   - Drive the app interactively via `npm run verify` (run `npm run verify -- help`
     for subcommands; add `--video` when multi-screen transitions/flows change):
     ```bash
     rm -rf .verify/issue-<N>
     npm run verify -- start --out .verify/issue-<N>/before [--video]
     npm run verify -- open s1 --app <checkout|admin|mcp> [--mobile] [--kiosk]
     # authenticate / seed with `seam sign-in`, `seam tap`, `seam seed`, etc.
     npm run verify -- step s1 "<neutral prose step caption>"
     npm run verify -- still s1 01-<screen>      # use `hover` + `still` on disabled buttons!
     # if a bill/PDF/mail is part of the change: `npm run verify -- seam bill <billId> --session s1`
     npm run verify -- stop
     ```
   - A screen or flow that only exists after your change does not need a
     `before` capture.
   - Open two or three of the PNGs in `.verify/issue-<N>/before/` with Read to
     confirm they show what you meant.

   Skip this for changes nobody sees (pure backend logic, refactors with
   identical UI/PDF/mail, tests).

2. If an approved plan exists (Step 1 marker found), follow it. Deviate only if you discover the plan is wrong — in that case, STOP, post a comment describing the deviation, and output `WORKQUEUE_RESULT: question | <summary>` instead.

3. Make focused, minimal changes following project conventions. No drive-by refactoring.

4. **Write the regression test.** This is non-negotiable unless the approved plan granted a testing exception.
   - **Logic changes** (bug fix, new behavior, state management): add or update **unit / integration tests**.
   - **Layout / UI changes** (styling, visibility, positioning, new components): add or update **e2e screenshot tests** (Playwright, `web/apps/checkout/e2e/*.spec.ts`).
   - If the change affects both, add both.
   - **What a person is told**: no string-matching test on UI copy; screenshot/journey tests cover the screen.
   - Verify the test actually exercises the fix — a test that passes on the unfixed code is not a regression test.

## Step 6: Run tests

### 6a. Unit + integration tests
Run with `timeout: 600000` (10 min) on the Bash tool:
npm run test:precommit

**The baseline was green before you started.** Any failure here is caused by your changes — you may NOT dismiss failures as "pre-existing" or "unrelated." If a test appears unrelated on the surface (different file, different area), dig until you understand the causal chain; flaky tests are almost always regressions in disguise.

If tests fail:
- Diagnose and fix — the baseline was green, so the cause is in your diff.
- If you cannot get tests passing after 2 attempts: report the failure with the specific test name and error.
- If the command times out: report it — do NOT retry.

### 6b. E2E tests (if any file under `web/` changed)
Run with `timeout: 600000`:
npm run test:web:e2e

If screenshot tests fail because the UI change is intentional, update the snapshots:
npm run test:web:e2e:update-snapshots

Re-run `npm run test:web:e2e` to confirm. Include the updated snapshot files in the commit.

### 6c. After captures + `walkthrough.md` + publish (UI / kiosk / PDF / mail changes)

If your change alters anything a person sees, write `.verify/issue-<N>/walkthrough.md`
with the `## Walkthrough` prose (`**Who:**`, `**Setup:**`, numbered prose
steps, `**Domain journeys:**`), drive `after` interactively via `npm run verify`,
and publish both `before/` and `after/` to `workqueue-media`:

```bash
npm run verify -- start --out .verify/issue-<N>/after [--video]
npm run verify -- open s1 --app <checkout|admin|mcp> [--mobile] [--kiosk]
# walk the changed flow from prose intent; capture transient banners and `hover` + `still` on disabled buttons!
npm run verify -- step s1 "<neutral prose step caption>"
npm run verify -- still s1 01-<screen>
# capture PDFs + EMAIL_CONTRACT cards when relevant: `npm run verify -- seam bill <billId> --session s1`
npm run verify -- stop
npx tsx scripts/wq-media.ts <N> .verify/issue-<N> --title "Vorher / Nachher"
```

Open **every** "after" PNG (including `-p2.png` PDF pages and mail cards) with
Read and check them against `docs/ux-review.md` and `docs/domains/*.md` — if a
screen looks wrong, fix it and re-capture before opening the PR. Keep the
Markdown `scripts/wq-media.ts` prints for Step 8. The media goes to the orphan
`workqueue-media` branch of this **public** repo: emulator/synthetic data only,
never point a capture at staging or production.

If capturing fails for a reason outside your change after one retry, make sure
`npm run verify -- stop` ran, continue without media, and write
`**Not recorded:** <why>` in the `## Walkthrough` section — never block a PR on
capture infra.

**Keep `.verify/issue-<N>/` on disk** when finishing (`.verify/` is gitignored,
so `git status --porcelain` stays clean): Phase 4c runs `visual-reviewer`
against `.verify/issue-<N>/` and cleans up `.verify/` before returning to
`main`.

## Step 7: Commit

Stage only the files you changed. Never `git add -A`.

git add <specific files>
git add web/apps/checkout/e2e/*.spec.ts-snapshots/*.png  # only if snapshots were updated
git commit -m "$(cat <<'EOF'
<type>: <description>

Closes #<N>

Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)"

Use an appropriate type: fix, feat, refactor, test, docs, etc.

## Step 8: Push and create PR

git push -u origin workqueue/issue-<N>

.claude/scripts/wq-gh.sh pr create --repo werkstattwaedi/machine-auth --title "<concise title>" --body "$(cat <<'PR_EOF'
## Summary
<what was changed and why, 1-3 bullets>

Closes #<N>

Deploy: <none — <why nothing has to be run around the deploy> | docs/deploy/YYYY-MM-DD-<slug>.md>

## Regression coverage
<name the test file(s) added or updated and what they assert. If an exception was approved, cite it and explain the alternative verification.>

## Test results
<pass/fail summary from Step 6>

## Walkthrough
**Who:** <the person and their device>
**Setup:** <what is already there>

1. <what they do in your captures, step by step, in words>

**Domain journeys:** <IDs from docs/domains/*.md the change touches, e.g. BIL-J4, or none>

<media markdown from Step 6c — or `**Not recorded:** <why>` if capture was impossible>

---
🤖 Automated by `/workqueue`
PR_EOF
)"

The `## Walkthrough` section is checked in CI by `walkthrough.yml` whenever the
PR touches web UI, `checkout-kiosk/renderer/`, PDFs, or `email-contract.ts`
(ADR-0059). If nothing user-visible looks different, replace the whole
`## Walkthrough` section with a single line:
`Walkthrough: none — <why nothing looks different>`.

If you published screenshots in Step 6c, post the same markdown on the issue
too, so it is visible to whoever follows the issue rather than the PR:

.claude/scripts/wq-gh.sh issue comment <N> --repo werkstattwaedi/machine-auth --body "$(cat <<'COMMENT_EOF'
<!-- claude-workqueue -->
Fix in <PR URL> — so sieht es aus:

<media markdown from Step 6c>
COMMENT_EOF
)"

## Step 9: Report

Output EXACTLY (with the real PR URL):
WORKQUEUE_RESULT: implemented | <one-line summary> | <PR URL>

## Error handling

If anything goes wrong that you cannot recover from:
WORKQUEUE_RESULT: error | <what went wrong>

Never leave uncommitted changes without reporting. Always output a `WORKQUEUE_RESULT` line.

--- END PROMPT ---

## Optional prepend: Implement mode banner

When the orchestrator's Phase 3 classified the issue as **IMPLEMENT**
(plan marker exists in comments AND `claude-workqueue-plan-review` label
is absent), it prepends this paragraph **before** the "You are a
workqueue worker…" line:

```
**Mode: IMPLEMENT.** Phase 3 already verified this issue has an
approved plan (marker present, plan-review label absent). Skip Steps
2-4 entirely. Your entry point is Step 5. Follow the most recent
`<!-- claude-workqueue-plan -->` comment; if the user posted comments
after it, treat those as part of the approved plan (refinements
override the original). Do not under any circumstances post a new
plan or re-triage — even if the user's revision comment seems to
invalidate the original plan, your job is to deliver, not to replan.
If implementation reveals the plan + revisions are genuinely
impossible to reconcile, STOP and emit
`WORKQUEUE_RESULT: question | <contradiction>` per Step 1's "Detect
approved plan" instructions.
```

(Without this banner, the worker falls back to Step 1's detection logic,
which should produce the same outcome — but the banner removes any
ambiguity for the most common path.)

## Optional prepend: Baseline note

If a Phase 2 self-heal PR is currently outstanding and not yet merged into
main, the orchestrator prepends this paragraph (with `<FIX_PR_URL>`
substituted) **before** the "You are a workqueue worker…" line:

```
**Baseline note:** the Phase 2 baseline failed on `main`; an auto-fix PR is
open at <FIX_PR_URL> and **not yet merged**. When you check out main for
your branch, your branch will be red on the failing test(s) until the
fix-PR merges. You may either (a) wait for the fix PR — mark your issue as
blocked and exit with `WORKQUEUE_RESULT: question | blocked on baseline
fix PR <FIX_PR_URL>` — or (b) rebase your branch onto the fix branch if
your work depends on it. Choose (a) by default.
```

(The orchestrator should normally skip Phases 3/4 entirely while a fix PR
is outstanding, so this prepend should be a rare edge case — kept here in
case the orchestrator decides a specific issue is independent of the
failing test.)
