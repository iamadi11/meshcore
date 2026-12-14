#!/usr/bin/env bash
# Documentation validation: relative markdown links resolve; required docs exist; ADR index complete.
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
while IFS= read -r f; do
  d=$(dirname "$f")
  grep -oE '\]\([^)#: ]+(#[^)]*)?\)' "$f" | sed -E 's/^\]\(//; s/\)$//; s/#.*//' | while read -r l; do
    [ -z "$l" ] && continue
    [ -e "$d/$l" ] || [ -e "$l" ] || { echo "broken link in $f -> $l"; echo x >> /tmp/.mc-doclinks.$$; }
  done
done < <(git ls-files '*.md' | grep -v node_modules)
[ -f /tmp/.mc-doclinks.$$ ] && { fail=1; rm -f /tmp/.mc-doclinks.$$; }
for f in README.md SECURITY.md docs/architecture/overview.md docs/security/threat-model.md specifications/protocol/meshcore-protocol.md; do
  [ -f "$f" ] || { echo "missing required doc $f"; fail=1; }
done
for adr in docs/decisions/[0-9]*.md; do
  n=$(basename "$adr" | cut -c1-4)
  grep -q "$n" docs/agent-state/DECISIONS.md || { echo "ADR $n not indexed in DECISIONS.md"; fail=1; }
done
[ $fail -eq 0 ] && echo "docs: passed" || { echo "docs: FAILED"; exit 1; }
