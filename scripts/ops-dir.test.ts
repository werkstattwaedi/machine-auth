// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { resolveOperationsDir } from "./ops-dir.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "ops-dir-test-"));
}

test("prefers OPERATIONS_CONFIG_DIR when set", () => {
  const root = makeTempDir();
  try {
    const custom = join(root, "custom-ops");
    const got = resolveOperationsDir(join(root, "repo"), {
      OPERATIONS_CONFIG_DIR: custom,
    });
    assert.equal(got, resolve(custom));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uses direct sibling when present", () => {
  const root = makeTempDir();
  try {
    const repo = join(root, "machine-auth");
    const ops = join(root, "machine-auth-operations");
    mkdirSync(repo, { recursive: true });
    mkdirSync(ops, { recursive: true });

    const got = resolveOperationsDir(repo, {});
    assert.equal(got, ops);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolves main checkout sibling from a nested git worktree", () => {
  const root = makeTempDir();
  try {
    const repo = join(root, "machine-auth");
    const ops = join(root, "machine-auth-operations");
    const nestedWt = join(root, "deep", "nested", "wt-1");
    mkdirSync(repo, { recursive: true });
    mkdirSync(ops, { recursive: true });
    mkdirSync(join(root, "deep", "nested"), { recursive: true });

    const gitEnv = { ...process.env };
    delete gitEnv.GIT_DIR;
    delete gitEnv.GIT_WORK_TREE;
    delete gitEnv.GIT_COMMON_DIR;
    delete gitEnv.GIT_INDEX_FILE;

    execFileSync("git", ["init", "-q", repo], { env: gitEnv });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { env: gitEnv });
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { env: gitEnv });
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-q", "-m", "init"], { env: gitEnv });
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "wt-branch", nestedWt], { env: gitEnv });

    const got = resolveOperationsDir(nestedWt, {});
    assert.equal(got, ops);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("falls back to direct sibling path when ops repo is absent", () => {
  const root = makeTempDir();
  try {
    const repo = join(root, "machine-auth");
    mkdirSync(repo, { recursive: true });

    const got = resolveOperationsDir(repo, {});
    assert.equal(got, join(root, "machine-auth-operations"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
