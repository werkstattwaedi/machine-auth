---
description: Record Step 0 (one combined walkthrough at HEAD of all UI changes since the last deploy), run headless domain invariants, drive full-seam domain journeys via `npm run verify`, audit 100% of screens/PDFs/mails with `visual-reviewer`, and compile `.dossier/release-dossier.html` + `verified-head.json` before deploying.
---

Read and follow `.agents/skills/verify-dossiers/SKILL.md`.

Arguments: `$ARGUMENTS` (optional: target environment `staging` or `prod` for `walkthrough:release`, `--since <ref>`, or a specific domain ID from `scripts/dossier/registry.ts` such as `billing`). With none, verify all registered domains in `scripts/dossier/registry.ts` at `HEAD`.
