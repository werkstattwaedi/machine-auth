---
name: design-session
description: Interactive design session for an issue whose UI or flow is still open — build clickable mockup variants, iterate with the user, and post the agreed design as an approved plan the workqueue implements.
---

# Design Session

Run an interactive UI/flow design session for the GitHub issue number the user specifies (if missing, ask for it).

The workqueue hands an issue over (label `claude-workqueue-design`) when open points are about *how the UI should look or flow*. Settle it visually with clickable mockups, then write the agreed plan back to the issue so the workqueue can implement it without asking again.

## 1. Understand what is being decided

- Run `gh issue view <N> --json title,body,comments,labels` and read everything, including any "Needs a design session" comment. Download and inspect every image in the issue (`curl -sL -o …`, then `read_file`).
- Read the components and routes involved, the ADRs they cite, and the e2e specs that exercise them.
- If there are no screenshots of today's screens, capture them: write a throwaway `web/apps/<app>/e2e/wq-issue-<N>.capture.ts` using `shot()` from `scripts/wq-capture/shot.ts`, run `scripts/wq-capture.sh <app> .wq-capture/issue-<N>/after`, and inspect the PNGs. Both are gitignored.
- Summarise briefly: what must be decided, constraints (kiosk vs. own device, German copy with "du", existing components, ADRs), and 2–3 concrete directions. Propose rather than interview.

## 2. Mock it up

Build **clickable HTML mockups** (using the `generative_ui` skill or a standalone HTML file in the artifact/scratch directory) that:
- **Look like the real app**: reuse colours, fonts, and radii from `web/modules` Tailwind styles, header with logo/account menu, step indicator, real German labels, realistic CHF amounts and names.
- **Show 2–3 labelled variants side by side** when the direction isn't picked yet.
- **Reach every state** by clicking and by URL hash (`#state=<name>`) for screenshotting: empty, loading, error, kiosk vs. own-device, mobile width where relevant.
- Support clickable flows from start to end, including cancel/back.

Iterate with the user and keep a short running list of agreed decisions.

## 3. Pin down the details

Before writing the plan, ensure these are decided:
- step-by-step flow, including cancel/back and timeout behaviour
- every screen state and the default
- exact German copy for buttons, headings, dialogs, toasts
- kiosk vs. own-device vs. admin differences
- edge cases and what is explicitly **out of scope**
- `docs/spec/` product rules: invoke the `spec-expert` subagent — task *derive* (mode *propose*) for existing uncovered screens, and task *word* for the change. Both go into the plan's *Spec* section.

## 4. Write it back to the issue

1. Render final mockup states with Playwright (`npx playwright screenshot --viewport-size=1280,800 "file://<abs path>.html#state=<name>" .wq-capture/issue-<N>/after/desktop/<NN>-<name>.png` and `--viewport-size=375,812` for mobile), inspect each PNG with `read_file`, and publish with `npx tsx scripts/wq-media.ts <N> .wq-capture/issue-<N> --title "Entwurf"` (skip images and say so if `~/.config/workqueue-app/env` is missing).
2. Draft the plan comment using the exact format in `.claude/commands/design-session.md` (starting with `<!-- claude-workqueue-plan -->` and containing Understanding, Design, Approach, Spec, Regression testing, Risks / open questions).
3. **Show the draft to the user and post only after explicit approval** (it is a public comment): `gh issue comment <N> --body-file …`.
4. If the user wants the workqueue to implement it, update labels:
   `gh issue edit <N> --remove-label claude-workqueue-design --remove-label claude-workqueue-plan-review --add-label claude-workqueue`
5. Clean up `.wq-capture/` and any throwaway `*.capture.ts` files.
