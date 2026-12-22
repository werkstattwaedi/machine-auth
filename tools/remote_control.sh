#!/bin/bash
# Copyright Offene Werkstatt Wädenswil
# SPDX-License-Identifier: MIT
#
# Runs `claude remote-control` for this repository, so that new sessions can
# be started from claude.ai/code or the Claude app. Each session gets its own
# git worktree under .claude/worktrees of the main checkout.
#
#   tools/remote_control.sh start    start it in a detached tmux session
#   tools/remote_control.sh attach   watch it (detach with Ctrl-b d)
#   tools/remote_control.sh status
#   tools/remote_control.sh stop
#
# It runs as long as this WSL distribution runs: keep the PC awake and the
# distribution up (the Claude desktop app or a WSL terminal keeps it up).
set -eu

TMUX_SESSION=machine-auth-remote-control
SCRIPT=$(realpath "$0")
# The main checkout, also when this is started from a worktree.
REPO=$(dirname "$(git -C "$(dirname "$SCRIPT")" rev-parse --path-format=absolute --git-common-dir)")

serve() {
  cd "$REPO"
  # Starts again if it ends, after a pause so a lasting failure (logged out,
  # no network) does not spin.
  while true; do
    claude remote-control \
      --name "machine-auth" \
      --spawn worktree \
      --no-create-session-in-dir \
      --permission-mode auto || true
    echo "$(date '+%F %T') remote-control ended; starting again in 30 s (Ctrl-C to stop)"
    sleep 30
  done
}

case "${1:-}" in
  start)
    if tmux has-session -t "=$TMUX_SESSION" 2>/dev/null; then
      echo "Already running. Attach with: $0 attach"
      exit 0
    fi
    tmux new-session -d -s "$TMUX_SESSION" -c "$REPO" "'$SCRIPT' _serve"
    echo "Started in tmux session $TMUX_SESSION. Attach with: $0 attach"
    ;;
  attach) exec tmux attach -t "=$TMUX_SESSION" ;;
  status)
    if tmux has-session -t "=$TMUX_SESSION" 2>/dev/null; then
      echo "Running:"
      tmux capture-pane -p -t "=$TMUX_SESSION:" | grep -v '^$' | tail -15
    else
      echo "Not running."
    fi
    ;;
  stop) tmux kill-session -t "=$TMUX_SESSION" && echo "Stopped." ;;
  _serve) serve ;;
  *)
    echo "usage: $0 start|attach|status|stop" >&2
    exit 2
    ;;
esac
