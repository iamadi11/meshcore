#!/usr/bin/env bash
# Generate a bounded, task-specific context pack instead of loading the whole repository.
# Usage: scripts/context-pack.sh "task description" [path ...]
# Output: .context/<slug>.md (printed path). Hard cap: $MAX_BYTES (default 60000).
set -euo pipefail
cd "$(dirname "$0")/.."
task=${1:-}; shift || true
[ -n "$task" ] || { task=$(sed -n 's/^\*\*Task:\*\* *//p' docs/agent-state/NEXT.md | head -1); }
[ -n "$task" ] || { echo "usage: context-pack.sh \"task\" [paths...]" >&2; exit 2; }
max=${MAX_BYTES:-60000}
slug=$(echo "$task" | tr 'A-Z' 'a-z' | tr -cs 'a-z0-9' '-' | cut -c1-48 | sed 's/-$//')
mkdir -p .context; out=.context/$slug.md
# Keywords: words >= 4 chars from the task, minus stopwords.
kw=$(echo "$task" | tr 'A-Z' 'a-z' | tr -cs 'a-z0-9' '\n' | awk 'length>=4' | grep -vxE 'with|that|this|from|into|make|implement|add|the|and|for|should|must|when' | sort -u | head -8)
pat=$(echo "$kw" | paste -sd'|' -)
{
  echo "# Context pack: $task"; echo "_generated $(date -u +%FT%TZ) at $(git rev-parse --short HEAD 2>/dev/null)_"; echo
  echo "## Contract (AGENTS.md, rules section)"; awk '/^## Rules/,/^## Map/' AGENTS.md | sed '$d'; echo
  echo "## Current state"; sed -n '1,30p' docs/agent-state/CURRENT.md; echo
  echo "## Next task"; cat docs/agent-state/NEXT.md; echo
  if [ -n "$pat" ]; then
    echo "## Relevant decisions"; grep -iE "$pat" docs/agent-state/DECISIONS.md | head -10 || true; echo
    echo "## Relevant lessons"; grep -iE -B1 -A3 "$pat" docs/engineering/lessons.md 2>/dev/null | head -40 || true; echo
    echo "## Relevant spec sections (headings)"; grep -inE "^#+ .*($pat)" specifications/protocol/*.md docs/architecture/*.md 2>/dev/null | head -20 || true; echo
  fi
  for p in "$@"; do
    echo "## Interfaces in $p"
    if [ -d "$p" ]; then files=$(find "$p" -name '*.rs' -o -name '*.ts' | grep -v node_modules | head -30); else files=$p; fi
    for f in $files; do grep -nE '^\s*pub (fn|struct|enum|trait|type|const|mod)|^export ' "$f" 2>/dev/null | sed "s|^|$f:|" | head -40; done
    echo
    echo "## Tests touching $p"; grep -rlE "$(basename "$p" .rs)" --include='*.rs' --include='*.ts' tests crates/*/tests sdks/typescript/test 2>/dev/null | head -10; echo
  done
} | head -c "$max" > "$out"
echo "$out ($(wc -c < "$out") bytes, cap $max)"
