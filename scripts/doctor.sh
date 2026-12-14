#!/usr/bin/env bash
# Detect missing prerequisites and repository misconfiguration. Exit non-zero on hard failures.
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0; warn=0
ok()   { printf '  [ok]   %s\n' "$*"; }
bad()  { printf '  [FAIL] %s\n' "$*"; fail=$((fail+1)); }
soft() { printf '  [warn] %s\n' "$*"; warn=$((warn+1)); }
need() { if command -v "$1" >/dev/null 2>&1; then ok "$1: $($1 --version 2>&1 | head -1)"; else bad "$1 missing ($2)"; fi; }
want() { if command -v "$1" >/dev/null 2>&1; then ok "$1 present"; else soft "$1 missing ($2)"; fi; }
echo "Toolchain"
need git "required"; need cargo "install via rustup"; need rustc "install via rustup"
need node "Node >= 22 required for the TS SDK"; need npm "ships with node"
want cargo-deny "optional: cargo install cargo-deny --locked (dependency policy)"
want gitleaks "optional: secret scanning; CI runs it"
want swiftc "optional: Swift bindings"; want kotlinc "optional: Kotlin bindings"
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$node_major" -ge 22 ] && ok "node major $node_major >= 22" || bad "node >= 22 required (global WebSocket, --experimental-strip-types)"
echo "Repository"
[ -f Cargo.lock ] && ok "Cargo.lock present" || bad "Cargo.lock missing"
for f in AGENTS.md CLAUDE.md docs/agent-state/CURRENT.md docs/agent-state/NEXT.md; do [ -f "$f" ] && ok "$f" || bad "$f missing"; done
git rev-parse --git-dir >/dev/null 2>&1 && ok "git repo on branch $(git branch --show-current)" || bad "not a git repo"
git remote get-url origin >/dev/null 2>&1 && ok "remote origin: $(git remote get-url origin)" || soft "no 'origin' remote (see docs/agent-state/BLOCKERS.md)"
[ -z "$(git status --porcelain 2>/dev/null)" ] && ok "working tree clean" || soft "uncommitted changes present"
for h in .claude/hooks/*.sh scripts/*.sh; do [ -x "$h" ] || bad "$h not executable"; done
echo "Summary: $fail failure(s), $warn warning(s)"
exit $((fail > 0))
