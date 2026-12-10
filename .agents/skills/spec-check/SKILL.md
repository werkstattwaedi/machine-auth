---
name: spec-check
description: Check the current branch against the product spec (docs/spec/) for contradictions, missing rules, stale rules, or inaccurate as-is commits. Uses the spec-expert subagent and .claude/spec-check.md.
---

# Spec Check

Check the current branch (or the base ref / PR number the user specifies) against `docs/spec/`.

1. Run `git fetch origin` so the base ref is current.
2. If the user gave a PR number, determine its base branch and save its body to a scratch file via `gh pr view <N> --json body --jq .body`. Otherwise default the base ref to `origin/main` (or the ref the user gave).
3. Invoke the `spec-expert` subagent via `invoke_subagent` with task **check**: instruct it to follow `.claude/spec-check.md` exactly, passing the base ref, the PR description file (if any), and no report file.
4. Present the report it returns. If running before pushing a feature change, fix every *Contradicts*, *Inconsistent*, *Rubric*, and *As is* finding, add qualifying *Missing* rules to `docs/spec/`, and note any remaining items for the PR body.
