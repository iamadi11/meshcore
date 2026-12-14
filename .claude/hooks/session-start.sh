#!/usr/bin/env bash
# SessionStart: print a compact state summary so every session starts from repository memory.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 0
echo "MeshCore — branch $(git branch --show-current 2>/dev/null), $(git status --porcelain 2>/dev/null | wc -l) uncommitted file(s)."
echo "NEXT:"; sed -n '1,12p' docs/agent-state/NEXT.md 2>/dev/null
echo "(Run 'make resume' for full state; use the resume-work skill.)"
