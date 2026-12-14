#!/usr/bin/env bash
# Reconstruct project state for a fresh agent session using bounded output.
set -euo pipefail
cd "$(dirname "$0")/.."
s=docs/agent-state
echo "== Branch / commits"; git branch --show-current; git log --oneline -8
echo; echo "== Uncommitted"; git status --porcelain | head -20 || true
echo; echo "== Worktrees"; git worktree list
echo; echo "== CURRENT (head)"; sed -n '1,40p' $s/CURRENT.md
echo; echo "== NEXT"; cat $s/NEXT.md
echo; echo "== Active blockers"; awk '/^## Active/,/^## Resolved/' $s/BLOCKERS.md | head -40
echo; echo "== Phase status"; grep -E '^\| *[0-9]' $s/PHASES.md || true
echo; echo "== Last session log entries"; tail -15 $s/SESSION_LOG.md
