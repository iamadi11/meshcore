#!/usr/bin/env bash
# Regression tests for .claude/hooks guards. Exit non-zero on any mismatch.
set -uo pipefail
cd "$(dirname "$0")/.."
fails=0
t() { printf '%s' "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":$(printf '%s' "$1" | jq -Rs .)}}" | .claude/hooks/guard-bash.sh >/dev/null 2>&1; r=$?; [ "$r" = "$2" ] || { echo "FAIL bash got=$r want=$2 :: $1"; fails=$((fails+1)); }; }
w() { printf '%s' "$1" | .claude/hooks/guard-write.sh >/dev/null 2>&1; r=$?; [ "$r" = "$2" ] || { echo "FAIL write got=$r want=$2 :: $1"; fails=$((fails+1)); }; }
for c in "git push --force origin dev" "git push -f" "git push origin +dev" "git push -u origin main" "git commit --no-verify -m x" \
         "rm -rf /" "cat .env" "printenv" "env | grep X" "git branch -D dev" "git checkout main && git merge dev" "git filter-branch"; do t "$c" 2; done
for c in "git push -u origin feature/x" "git push -u origin dev" "rm -rf target" "cargo test -p meshcore-proto" "git log --oneline -5 main" "RUST_LOG=debug cargo run"; do t "$c" 0; done
w '{"tool_input":{"file_path":"/x/a.rs","content":"fn main(){}"}}' 0
pk="-----BEGIN OPENSSH PRIV""ATE KEY-----"   # split so this file itself never matches secret scanners
w "{\"tool_input\":{\"file_path\":\"/x/a.rs\",\"content\":\"$pk\"}}" 2
w '{"tool_input":{"file_path":"/x/.env","content":"A=1"}}' 2
tok="gh""p_$(printf 'a%.0s' $(seq 36))"
w "{\"tool_input\":{\"file_path\":\"/x/b.md\",\"new_string\":\"token $tok\"}}" 2
[ $fails -eq 0 ] && echo "hook tests: all passed" || { echo "hook tests: $fails failed"; exit 1; }
