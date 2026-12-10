---
name: code-review
description: Review code changes (staged, unstaged, or specific files) for quality, spec/deploy compliance, and consistency with project documentation.
---

# Code Review

Invoke the `code-reviewer` subagent via `invoke_subagent` to review the code changes the user asked for (staged, unstaged, branch diff, or specific files).

When delegating to `code-reviewer`, pass the requested scope (or default to `git diff HEAD`). Also spawn relevant domain experts (`docs-expert`, `pigweed-expert`, `lvgl-expert`, `pn532-expert`, `ntag424-expert`, or `spec-expert` when user-visible behaviour changed) in parallel if needed, and present a consolidated review summary.
