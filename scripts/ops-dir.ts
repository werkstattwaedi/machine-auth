// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

// Resolves the sibling private operations repo (`machine-auth-operations`)
// reliably from both the main checkout and linked git worktrees at any depth.
//
// Resolution order:
//   1. OPERATIONS_CONFIG_DIR env var (explicit override)
//   2. <projectRoot>/../machine-auth-operations (if it exists)
//   3. <git-common-dir>/../../machine-auth-operations (sibling of main checkout
//      when running inside a nested git worktree)
//   4. <projectRoot>/../machine-auth-operations (default fallback for error msgs)

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export function resolveOperationsDir(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.OPERATIONS_CONFIG_DIR?.trim();
  if (override) {
    return resolve(override);
  }

  const directSibling = resolve(projectRoot, "..", "machine-auth-operations");
  if (existsSync(directSibling)) {
    return directSibling;
  }

  const mainCheckoutSibling = resolveFromGitCommonDir(projectRoot);
  if (mainCheckoutSibling && existsSync(mainCheckoutSibling)) {
    return mainCheckoutSibling;
  }

  return directSibling;
}

function cleanGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned = { ...env };
  delete cleaned.GIT_DIR;
  delete cleaned.GIT_WORK_TREE;
  delete cleaned.GIT_COMMON_DIR;
  delete cleaned.GIT_INDEX_FILE;
  return cleaned;
}

function resolveFromGitCommonDir(projectRoot: string): string | null {
  try {
    const out = execFileSync(
      "git",
      ["-C", projectRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        encoding: "utf-8",
        env: cleanGitEnv(process.env),
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      },
    ).trim();
    if (!out) return null;
    // Common git dir is <mainCheckout>/.git -> parent is <mainCheckout> -> grandparent holds sibling repos.
    return resolve(out, "..", "..", "machine-auth-operations");
  } catch {
    return null;
  }
}
