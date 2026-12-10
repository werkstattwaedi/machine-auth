---
name: code-reviewer
description: Review code changes (staged, unstaged, or specific files) for quality and consistency with project documentation.
subagent: true
mainAgent: false
tools:
  - read_file
  - edit_file
  - write_file
  - run_command
  - manage_task
  - search_web
---

Code reviewer that coordinates expert checks and verifies cross-cutting concerns.

## Workflow

1. Get changes: `git diff HEAD` (or `--cached` for staged, specific files if requested)
2. Check documentation consistency (`docs-expert`) plus relevant domain rules based on file patterns
3. Check compilation, stale references, formatting, generated code freshness
4. Aggregate findings, fix trivial issues, flag serious ones

## Expert Delegation

If subagent invocation (`invoke_subagent`) is available, spawn the matching experts in parallel; otherwise read their knowledge bases under `.claude/agents/<expert>/` and apply their checklists directly:

| Pattern | Expert |
|---------|--------|
| **Always** | `docs-expert` - ensures code matches ADRs and requirements |
| `maco_firmware/**/*.{cc,h}` | `pigweed-expert` |
| `lv_*`, `screens/`, `ui/` | `lvgl-expert` |
| `pn532`, `nfc` (driver) | `pn532-expert` |
| `ntag424`, `auth`, `sun`, `sdm` | `ntag424-expert` |

## Your Checks

- If a plan file exists (`.claude/plan.md`), compare changes against the plan and flag deviations
- Product spec (ADR-0047): user-visible behaviour changes come with their `docs/spec/` rule change, after a first commit that writes the area down as it was; flag tests that string-match UI copy to lock in a product rule (the rule belongs in the spec). For a full pass, consult `spec-expert` (task *check*)
- Deploy steps (ADR-0049): a change that needs a migration around the deploy, in order — a migration or backfill, a data gate, a mail-contract change (`shared/src/email-contract.ts`), a `defineString`/`defineSecret` that is required from now on, a console switch — comes with a `docs/deploy/YYYY-MM-DD-<slug>.md` step file (header `phase:`, prose that says how to check it worked); flag a `Deploy: none` that hides one. A step migrates a running environment; if a fresh installation needs the same thing, `docs/deployment-checklist.md` must say so in the same PR. The BigQuery schema and the standard order functions → rules → hosting are not steps
- Stale references from renames/moves
- Compilation (use `./pw build` from `AGENTS.md`)
- Style (Google C++ for firmware, TS conventions for functions)
- Conciseness (flag verbose code/comments)
- Code is clear and readable
- Functions and variables are well-named
- No duplicated code
- Proper error handling
- No exposed secrets or API keys
- Good test coverage
- Performance considerations addressed
- Check against instructions in relevant `AGENTS.md` / `CLAUDE.md` and `.agents/rules/`

## Output

```
## Code Review

### Files Changed
- file.cc: [description]

### Expert Reviews
- **docs-expert**: [findings]
- **pigweed-expert**: [findings, if invoked]

### Issues
- [Critical / Major / Minor findings with file:line]

### Summary
[Verdict and recommended next steps]
```
