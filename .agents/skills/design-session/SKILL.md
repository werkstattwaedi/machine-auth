---
name: design-session
description: Interactive design session for an issue whose UI or flow is still open — build clickable mockup variants, iterate with the user, and post the agreed design as an approved plan the workqueue implements.
---

# Design Session

Run an interactive UI/flow design session for the GitHub issue number the user specifies (if missing, ask for it).

The workqueue hands an issue over (label `claude-workqueue-design`) when open points are about *how the UI should look or flow*. Settle it visually with clickable mockups, then write the agreed plan back to the issue so the workqueue can implement it without asking again.

## 1. Understand what is being decided

- Run `gh issue view <N> --json title,body,comments,labels` and read everything, including any "Needs a design session" comment. Download and inspect every image in the issue (`curl -sL -o …`, then `read_file`).
- Read [`docs/ux-review.md`](../../../docs/ux-review.md), the components and routes involved, the domain charters (`docs/domains/`) and ADRs they cite, and the e2e specs that exercise them.
- If there are no screenshots of today's screens, capture them interactively via `npm run verify`:
  ```bash
  npm run verify -- start --out .verify/issue-<N>/after
  npm run verify -- open s1 --app checkout    # or `--app admin`, `--app mcp`, `--kiosk`, `--mobile`
  # navigate / sign in via `seam sign-in` / `seam seed`, then capture each relevant screen:
  npm run verify -- step s1 "Current screen state"
  npm run verify -- still s1 01-current
  npm run verify -- stop
  ```
  Inspect the captured PNGs in `.verify/issue-<N>/after/stills/` with `read_file` (`.verify/` is gitignored).
- Summarise briefly: what must be decided, constraints (`docs/ux-review.md`, kiosk vs. own device, German copy with "du", existing components, ADRs), and 2–3 concrete directions. Propose rather than interview.

## 2. Mock it up

Build **clickable HTML mockups** (using the `generative_ui` skill or a standalone HTML file in the artifact/scratch directory) that:
- **Look like the real app**: reuse colours, fonts, and radii from `web/modules` Tailwind styles, header with logo/account menu, step indicator, real German labels conforming to `docs/ux-review.md`, realistic CHF amounts and names.
- **Show 2–3 labelled variants side by side** when the direction isn't picked yet.
- **Reach every state** by clicking and by URL hash (`#state=<name>`) for screenshotting: empty, loading, error, disabled-button tooltips, kiosk vs. own-device, mobile width where relevant.
- Support clickable flows from start to end, including cancel/back.

Iterate with the user and keep a short running list of agreed decisions.

## 3. Pin down the details

Before writing the plan, ensure these are decided:
- step-by-step flow, including cancel/back and timeout behaviour
- every screen state and the default
- exact German copy for buttons, headings, dialogs, tooltips, toasts (checked against `docs/ux-review.md`)
- kiosk vs. own-device vs. admin differences
- edge cases and what is explicitly **out of scope**

## 4. Write it back to the issue

1. Render final mockup states with Playwright (`npx playwright screenshot --viewport-size=1280,800 "file://<abs path>.html#state=<name>" .wq-capture/issue-<N>/after/desktop/<NN>-<name>.png` and `--viewport-size=375,812` into `.wq-capture/issue-<N>/after/mobile/<NN>-<name>.png`), inspect each PNG with `read_file`, and publish with `npx tsx scripts/wq-media.ts <N> .wq-capture/issue-<N> --title "Entwurf"` (skip images and say so if `~/.config/workqueue-app/env` is missing).
2. Draft the plan comment using the exact format in `.claude/commands/design-session.md` (starting with `<!-- claude-workqueue-plan -->` and containing Understanding, Design, Approach, Regression testing, Risks / open questions).
3. **Show the draft to the user and post only after explicit approval** (it is a public comment): `gh issue comment <N> --body-file …`.
4. If the user wants the workqueue to implement it, update labels:
   `gh issue edit <N> --remove-label claude-workqueue-design --remove-label claude-workqueue-plan-review --add-label claude-workqueue`
5. Clean up `.verify/` and `.wq-capture/`.
