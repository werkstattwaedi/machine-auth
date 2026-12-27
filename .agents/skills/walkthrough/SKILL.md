---
name: walkthrough
description: Interactively record a visual & full-seam walkthrough of a UI, kiosk, PDF, or email change (before and after via `npm run verify`), have `visual-reviewer` audit it against `docs/ux-review.md` and `docs/domains/*.md`, and publish it to the PR.
---

# Walkthrough of a UI, Kiosk, PDF, or Email Change

Every PR that changes what people see—web UI components/styles/HTML (`.tsx`/`.css`/`.html`), `checkout-kiosk/renderer/`, PDF builders (`*_pdf.ts`), `shared/src/email-contract.ts`, or user-facing German copy in plain `.ts` files—carries a `## Walkthrough` section ([ADR-0059](../../../docs/adr/0059-unified-visual-verification.md); `.github/workflows/walkthrough.yml` runs `scripts/check-walkthrough.ts` in CI on `.tsx`/`.css`/`.html`, `*_pdf.ts`, and `email-contract.ts`, while user-facing German copy in plain `.ts` files is enforced in code review per [`REVIEW.md`](../../../REVIEW.md)).

Read [`docs/ux-review.md`](../../../docs/ux-review.md) before designing or editing screens, and run this workflow once your implementation is complete and before opening or updating the PR.

Nothing looks different to any user (pure refactoring, internal rename, identical DOM/PDF/mail output)? Put a single line in the PR description instead of the section and stop here:

```markdown
Walkthrough: none — <why nothing looks different>
```

---

## 1. Decide: Pictures vs. `--video`

Choose based on **what changed**, not how many clicks it takes to reach it:

- **Pictures (default, omit `--video`)** when each changed screen, rendered PDF page, or `EMAIL_CONTRACT` card stands on its own: copy, labels, layout, disabled states/tooltips, PDF formatting, or email variables.
- **Video (`--video`)** when the change is in **transitions, timing, or multi-screen flow**: what a button leads to, redirects/returns (e.g. online payment return), countdowns, or step progression. The offscreen recorder freezes its timeline (`speed = Infinity`) between CLI commands so your thinking pauses never appear, and outputs both **VP9 `.webm`** (`video.webm` + `clips/*.webm`, uploaded via `gh --attach` for native `<video controls>` playback on GitHub PRs and embedded in `verify:page` / `release-dossier.html`) and **animated `.webp`** (`video.webp` + `clips/*.webp`, for inline `<img>` fallback on `workqueue-media`).

---

## 2. Write `.verify/<name>/walkthrough.md`

Write prose intent—never CSS/test selectors—so humans can review it at a glance and `/verify-dossiers` can walk all release UI changes together in Step 0 at release time:

```markdown
## Walkthrough

**Who:** signed-in member on their mobile phone.
**Setup:** an open visit with CHF 12.00 of material; online payment is authorized while capture is still pending.

1. They open the visit from the account menu and start online payment.
2. After authorizing payment, they return to their account overview while settlement is still in flight.
3. Once settlement completes, they inspect the issued Quittung PDF and receipt email.

**Domain journeys:** BIL-J4
```

- **`**Domain journeys:**`** lists every journey ID from `docs/domains/*.md` that this change touches (e.g. `BIL-J4, BIL-J5`), or `none` when the change exercises a rare/auxiliary flow outside the 3–5 frequent domain journeys.
- Save this Markdown to `.verify/<name>/walkthrough.md`.

---

## 3. Drive `after` Interactively (`npm run verify`)

No throwaway `*.walkthrough.ts` scripts! Drive the running emulator + Vite stack interactively via `npm run verify -- <command>` (run `npm run verify -- help` for full flag details):

```bash
# 1. Start an isolated PORT_BLOCK emulator + Vite daemon (add --video when filming flows)
npm run verify -- start --out .verify/<name>/after [--video]

# 2. Seed / authenticate via full-seam helpers as needed
npm run verify -- open s1 --app checkout --mobile    # or `--app admin`, `--app mcp`, `--kiosk`
npm run verify -- seam sign-in s1 member             # or `admin`, an email, `seam tap`, `seam seed …`

# 3. Walk each prose step with neutral captions (never editorialize in captions—the reviewer reads them!)
npm run verify -- step s1 "1. Open the visit and start online payment"
npm run verify -- click s1 "role=link|Offener Besuch"
npm run verify -- still s1 01-open-visit             # pass --scrolled when content continues below the fold

# 4. Whenever a bill/PDF/email is minted, capture all PDF pages (-p1.png, -p2.png) + EMAIL_CONTRACT card
npm run verify -- seam bill <billId> --session s1 --label "Online Quittung"

# 5. Stop cleanly (flushes steps.json, encodes .webp + .webm animations if --video, releases PORT_BLOCK)
npm run verify -- stop
```

### Critical Capture Discipline for `visual-reviewer`

- **`visual-reviewer` judges stills (and deliverables), not live DOM:**
  - Capture transient banners, toasts, dialogs, and error/in-flight states with `still` while they are visible on screen.
  - **Disabled buttons require tooltips (`docs/ux-review.md`):** whenever a screen has a disabled action relevant to the flow, run `npm run verify -- hover <session> <target>` followed immediately by `npm run verify -- still <session> <name>-tooltip` so the tooltip is visible in the still!
- **Open your own stills & PDF/mail PNGs** with `read_file` right after capturing to verify nothing was missed or mistimed.
- **Synthetic / emulator data only:** everything published to a PR is public.

---

## 4. Drive `before` (If the Flow Existed Before)

Skip this step only for brand-new screens/flows that had no prior equivalent. Otherwise record `before` against the merge-base commit—`verify start --ref` manages a temporary detached git worktree automatically without touching your working tree:

```bash
npm run verify -- start --out .verify/<name>/before --ref "$(git merge-base HEAD origin/main)" [--video]
# Walk the old flow naturally from prose intent — no dual-version selector hacks!
npm run verify -- open s1 --app checkout --mobile
...
npm run verify -- stop
```

---

## 5. Run Fresh-Eyes Black-Box `visual-reviewer`

Spawn a fresh `visual-reviewer` subagent (never a fork that inherits your coding context!). Pass it **only**:
- Target directory: `.verify/<name>`
- Any touched domain charter path(s): e.g. `docs/domains/billing.md`

It reads `walkthrough.md`, `docs/ux-review.md`, and the domain charter(s), inspects 100% of `after/` and `before/` PNGs (including `-p2.png` PDF pages and mail cards), and writes `.verify/<name>/verdict.json`:

- **`NOT OK` (`isNew: true` blocker/major):** Fix the code, re-record `.verify/<name>/after`, and re-run a fresh `visual-reviewer` subagent. (If you believe the finding is mistaken, explain why to the human in the PR description.)
- **`OK with remarks`:** Fix quick `isNew` polish items if they belong to your change; summarize remaining remarks or pre-existing (`isNew: false`) findings in the PR's `## Walkthrough` section.

---

## 6. Publish Media & Put `## Walkthrough` on the PR

1. *(Optional)* Render the report page (one light design and order for all reports: verdict, needs your attention, what changed, not covered; it reads `walkthrough.md` and `verdict.json`). **Never design a report page yourself**, not for a file and not for a private claude.ai page either: publish the generated `page/` folder as it is, and change `scripts/verify/report-theme.ts` / `report-parts.ts` if something is missing:
   ```bash
   npm run verify:page -- --dir .verify/<name> --title "<concise title>"
   ```
2. Write the `## Walkthrough` prose (`**Who:**`, `**Setup:**`, numbered steps, `**Domain journeys:**`, with `**Review:** <OK | OK with remarks | NOT OK>` and any remarks as the first lines under the heading, before `**Who:**`, as in the report) into the PR description, then publish `before/` + `after/` stills, PDF/mail PNGs, and clips directly onto the PR via `npm run verify:publish`:
   ```bash
   # Preferred (uses `gh 2.99+ --attach` when user OAuth `gho_` is active, uploading to
   # GitHub `user-attachments` for native inline `<video controls>` players on desktop & phone,
   # and splicing the media block directly into `## Walkthrough` on PR <N>):
   npm run verify:publish -- --pr <PR-number> .verify/<name> --title "Vorher / Nachher"

   # Or post as a PR or issue comment:
   npm run verify:publish -- --comment-pr <PR-number> .verify/<name> --title "Vorher / Nachher"
   npm run verify:publish -- --comment-issue <issue-number> .verify/<name> --title "Vorher / Nachher"
   ```
   When running headless under a GitHub App installation token (`ghs_...`, e.g. `/workqueue`), `verify:publish` automatically falls back to the orphan `workqueue-media` branch and embeds animated `video.webp` via `<img>` (because GitHub strips `<video>` tags pointing to `raw.githubusercontent.com`, whereas animated `.webp` plays inline via GitHub Camo on desktop and mobile). You can also run `npm run verify:publish -- <slug> .verify/<name>` without `--pr` to print standalone `workqueue-media` Markdown.
   *(Use `**Not recorded:** <why>` only when recording is genuinely impossible.)*
3. Clean up `.verify/<name>` (`rm -rf .verify/<name>`) once published. When a later commit on the PR changes the screens, re-record and update the `## Walkthrough` section.
