---
name: code-review
description: Review a branch before pushing (or staged changes, specific files) for bugs, quality, deploy compliance, and consistency with project documentation.
---

# Code Review

Invoke the `code-reviewer` subagent via `invoke_subagent` to review the code changes the user asked for (staged, unstaged, branch diff, or specific files).

When delegating to `code-reviewer`, pass the requested scope (or default to the whole branch including uncommitted work: `git fetch origin main && git diff --merge-base origin/main`, plus untracked files from `git status`). Also spawn relevant domain experts (`docs-expert`, `pigweed-expert`, `lvgl-expert`, `pn532-expert`, or `ntag424-expert`) in parallel if needed, and present a consolidated review summary.
