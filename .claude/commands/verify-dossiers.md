---
description: Record what the release changes on the screens, then build (via GitHub Actions parallel matrix or local port blocks) and visually audit all full-seam domain verification dossiers at HEAD before deploying.
---

Read and follow `.agents/skills/verify-dossiers/SKILL.md`.

Arguments: $ARGUMENTS (optional: specific domain ID such as `billing`, `--local` to run legs locally via `port-block.ts` instead of GitHub Actions, or an existing `dossiers.yml` run ID). With none, verify all registered domains in `scripts/dossier/registry.ts` at `HEAD`.
