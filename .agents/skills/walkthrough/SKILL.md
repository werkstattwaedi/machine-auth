---
name: walkthrough
description: Record a visual walkthrough of a change that people can see (screenshots, or a video when a flow changed; before and after), have it reviewed, and put it on the pull request. Use before opening a PR that touches the UI or a PDF, and when a UI change on an open PR makes its recording out of date.
---

# Walkthrough of a UI change

Every PR that changes what people see carries a `## Walkthrough` section (ADR-0059, checked by `scripts/check-walkthrough.ts`): the flow in words, and a recording of it. A person can then review the change by looking, before or after the merge. Do it when the code is finished, before the review of the branch.

Nothing looks different (a refactoring, a prop renamed)? Write `Walkthrough: none — <why>` and stop here. Texts and labels in plain `.ts` files count as visible, though the check doesn't see them.

## Pictures or video?

Decide by **what changed**, not by how long the way to it is:

- **Pictures** when each changed screen can be judged by itself: a text, a label, a colour, a layout, a new field, a PDF. One step per changed screen, no steps in between.
- **Video** when the change is in what happens from one screen to the next: a new or changed flow, what a button leads to, waiting, coming back, an animation.

When in doubt, pictures: they are quicker to look at. Most fixes are pictures.

## 1. Write the words

They stay in the PR, and at release time a new recording of all changes together is made from them. So they describe what the person does, not selectors, and nothing about what was wrong.

```markdown
## Walkthrough

**Who:** signed-in member on their own phone.
**Setup:** an open visit from yesterday with CHF 6 of material. The payment provider approves at once; the money arrives minutes later.

1. They open the menu and go to the open visit.
2. They pay online, approve it on the provider's page and come back.
3. They look at their account while the money is on its way.
4. The money arrives. They come back to the page of the payment and look at the receipt.

**Domain journeys:** BIL-J4
```

- Cover the state the change is about, how the person gets there and away again, and where it ends. Say how they come back to a page.
- One flow, about a minute. Two unrelated flows are two scripts, each with its own folder, reviewer and page; in the PR they share the one `## Walkthrough` section, with numbered steps for both.
- **Domain journeys:** the ones of `docs/domains/*.md` the change touches, or "none".

Save the section's text as `.walkthrough/<name>/walkthrough.md`; `<name>` is the one of the script below.

## 2. Write a throwaway script

`web/apps/<app>/e2e/<name>.walkthrough.ts`, ignored by git and never committed: it wouldn't survive the next change of the UI. Use the e2e helpers of the app for signing in and seeding.

```ts
import { test, expect } from "@playwright/test"
import { Recorder } from "../../../../scripts/walkthrough/recorder"

test("walkthrough", async ({ page, browser }) => {
  // Sign in, seed, open the first screen and wait for it.
  const rec = await Recorder.start(page, browser)
  await rec.step("They open the menu.", async () => {
    await rec.tap(page.getByRole("button", { name: "Menü" }))
    await expect(page.getByRole("link", { name: /Besuch/ })).toBeVisible()
    await rec.still("menu")
  })
  await rec.finish()
})
```

- `step` makes one clip. Its caption is **neutral**, what the person does and never what is right or wrong with it: the reviewer reads it.
- `still` in every step, after waiting for what the step is about; `{ scrolled: true }` when the page goes on below. `fast(10, wait)` for a real wait. `pdf(storagePath)` shows a document.
- The apps keep a connection open, so never wait for `networkidle`.
- The script also has to play on the version before: find things by role, and where the old version differs, look first and branch.
- A page of an outside provider is a stand-in served with `context.route`. Feature flags: `setFeatureFlags`.
- The default is a phone for the checkout and a desktop for the admin app. For the kiosk or another size use `test.use({ viewport, isMobile: false, hasTouch: false })`.
- **Only made-up data.** The repository is public, and so is everything attached to its PRs.

The MCP app has no runner yet: attach stills taken in its e2e setup. Something visible that can't be recorded at all keeps its words, with `**Not recorded:** <why>` in place of the recording.

## 3. Record

One command records both versions at the same time:

```bash
git worktree add --detach <dir> "$(git merge-base origin/main HEAD)" && (cd <dir> && scripts/wt-init.sh)
npm run walkthrough -- --app checkout --script <name> --before <dir> --stills --keep   # in the background
```

`--stills` takes only the pictures. With `--keep` everything stays up, so the next take costs seconds and not a new start. Each take prints one `TAKE-DONE` line per version, with the errors if it failed (all of it: `take.log` and `run.log` in `.walkthrough/<name>/{after,before}/`). Then:

- Something is wrong in the script: fix it and `echo stills > .walkthrough/<name>/again`. Both versions play the script as it is by then.
- The pictures are right and it's a flow: `echo video > .walkthrough/<name>/again`.
- Done: `touch .walkthrough/<name>/stop` (killing the npm command can leave the emulators running), and remove the worktree at the end of the work.

Get the script right with pictures first; record the video once. A new take removes the old recording and its verdict. Each take plays against the same emulators, so the script seeds what it needs itself and must not trip over what the last take left. The functions are built at the start: after changing them, stop and start again. No `--before` for something entirely new.

In the video, a pause for the viewer starts when the screen has stopped changing. Data that arrives later than a moment needs an `expect` at the end of its step, or the video shows the screen without it.

Open the stills yourself, and run the legs of the domain journeys you named (`npx tsx scripts/run-dossier-leg.ts --leg billing-checkout`; `--list-json` lists them).

## 4. Have it reviewed

Start the `walkthrough-reviewer` agent, never a fork: it must not know what you changed. Give it the path of `.walkthrough/<name>/` and nothing else. It writes `verdict.json` there; recording again removes it.

- **block:** fix it, record again, and have a new reviewer look at it. If you think it's wrong, leave it and say so to the human.
- **remark, question:** fix what is quick and belongs to the change; tell the human the rest. Something old gets its own PR or issue.

## 5. Put it on the PR

```bash
npm run walkthrough:page -- --script <name> --title "<what changed>" --intro "PR #…. <one sentence>" --journeys BIL-J4
```

makes one page in `.walkthrough/<name>/page/`. Then either

- publish that folder as an artifact (Claude Code: `publish_files`, with every file of the folder; private until its owner shares it) and link it in the section, or
- attach `video.webm` of both versions and the important stills to the PR (`gh pr edit --attach`, from gh 2.99 on; `gh pr edit --help` shows whether yours has it).

If neither is possible here, ask the human to drop the files into the PR.

Say in the section what the reviewer found and what you left. When a later push changes the screens, record again and replace the link.

## When a person comments on a walkthrough

Fix the case. If the comment would hold for other screens too, propose the rule for `docs/ux-review.md` in the same PR: that file is how the reviewer learns.
