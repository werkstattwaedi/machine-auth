#!/usr/bin/env bash
# Copyright Offene Werkstatt Wädenswil
# SPDX-License-Identifier: MIT
#
# Bootstrap a freshly created git worktree for fast, selective setup:
#   - Default: JS/TS workspaces only (submodules stay uninitialized -> 0 GB).
#   - --firmware: initialize only the 5 firmware/gateway build submodules using
#     --reference-if-able against the main checkout's .git/modules, skipping
#     the 3.5 GB third_party/particle/third_party/docs unless --with-docs is set.
#   - --all: both JS/TS workspaces and firmware submodules.
#
# Usage (from inside a worktree, or pass a worktree path):
#   scripts/wt-init.sh [--firmware] [--with-docs] [--all] [--no-env] [worktree-dir]

set -euo pipefail

MODE="js"
WITH_DOCS=false
RUN_ENV=true
TARGET_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --firmware)
      if [[ "$MODE" == "all" ]]; then :; else MODE="firmware"; fi
      shift
      ;;
    --with-docs)
      WITH_DOCS=true
      if [[ "$MODE" == "js" ]]; then MODE="firmware"; fi
      shift
      ;;
    --all)
      MODE="all"
      shift
      ;;
    --no-env)
      RUN_ENV=false
      shift
      ;;
    -h|--help)
      sed -n '4,13p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
    *)
      if [[ -n "$TARGET_DIR" ]]; then
        echo "Unexpected extra argument: $1" >&2
        exit 2
      fi
      TARGET_DIR="$1"
      shift
      ;;
  esac
done

if [[ -z "$TARGET_DIR" ]]; then
  TARGET_DIR="$(git rev-parse --show-toplevel)"
else
  TARGET_DIR="$(cd "$TARGET_DIR" && pwd)"
fi

cd "$TARGET_DIR"

COMMON_GIT_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
THIS_GIT_DIR="$(git rev-parse --path-format=absolute --git-dir)"

# Resolve operations repo (env override -> direct sibling -> main checkout sibling).
resolve_ops_dir() {
  if [[ -n "${OPERATIONS_CONFIG_DIR:-}" ]]; then
    echo "$OPERATIONS_CONFIG_DIR"
    return
  fi
  local direct
  direct="$(cd "$TARGET_DIR/.." && pwd)/machine-auth-operations"
  if [[ -d "$direct" ]]; then
    echo "$direct"
    return
  fi
  local via_common
  via_common="$(cd "$COMMON_GIT_DIR/../.." && pwd)/machine-auth-operations"
  if [[ -d "$via_common" ]]; then
    echo "$via_common"
    return
  fi
  echo ""
}

init_js() {
  echo "==> Installing npm workspaces (preferring local cache)..."
  npm ci --prefer-offline

  if [[ "$RUN_ENV" == true ]]; then
    local ops_dir
    ops_dir="$(resolve_ops_dir)"
    if [[ -n "$ops_dir" && -f "$ops_dir/config.jsonc" ]]; then
      echo "==> Generating .env files from $ops_dir..."
      OPERATIONS_CONFIG_DIR="$ops_dir" npm run generate-env
    else
      echo "==> Operations repo not found; skipping generate-env (tests use committed .env.test)."
    fi
  fi
}

init_submodule() {
  local sub="$1"
  local recursive="${2:-false}"
  local ref_args=()

  if [[ "$COMMON_GIT_DIR" != "$THIS_GIT_DIR" && -d "$COMMON_GIT_DIR/modules/$sub" ]]; then
    ref_args=(--reference-if-able "$COMMON_GIT_DIR/modules/$sub")
  fi

  local rec_args=()
  if [[ "$recursive" == true ]]; then
    rec_args=(--recursive)
  fi

  echo "  -> $sub"
  git submodule update --init "${rec_args[@]}" "${ref_args[@]}" -- "$sub"
}

init_firmware() {
  echo "==> Initializing firmware/gateway build submodules (skipping 3.5 GB particle docs)..."
  init_submodule "third_party/etl/etl" false
  init_submodule "third_party/lvgl/lvgl" false
  init_submodule "third_party/pigweed" false
  init_submodule "third_party/sdl/SDL" false
  init_submodule "third_party/particle/third_party/device-os" true

  if [[ "$WITH_DOCS" == true ]]; then
    echo "==> Initializing Particle docs submodule (--with-docs)..."
    init_submodule "third_party/particle/third_party/docs" false
  fi
}

case "$MODE" in
  js)
    init_js
    ;;
  firmware)
    init_firmware
    ;;
  all)
    init_js
    init_firmware
    ;;
esac

echo "==> Worktree ready: $TARGET_DIR (mode: $MODE)"
