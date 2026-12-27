---
description: Run headless domain invariants, extract merged UI walkthroughs since the last deploy, drive full-seam domain journeys + uncovered release flows via `npm run verify`, audit 100% of screens/PDFs/mails with `visual-reviewer`, and compile `.dossier/release-dossier.html` before deploying.
---

Read and follow `.agents/skills/verify-dossiers/SKILL.md`.

Arguments: `$ARGUMENTS` (optional: target environment `staging` or `prod` for `walkthrough:release`, `--since <ref>`, or a specific domain ID from `scripts/dossier/registry.ts` such as `billing`). With none, verify all registered domains in `scripts/dossier/registry.ts` at `HEAD`.
