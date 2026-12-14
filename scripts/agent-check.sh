#!/usr/bin/env bash
# Verify agent changes before integration: forbidden patterns, state files, secrets, unsafe usage.
set -uo pipefail
cd "$(dirname "$0")/.."
base=${BASE:-$(git merge-base HEAD dev 2>/dev/null || git rev-list --max-parents=0 HEAD | tail -1)}
fail=0
changed=$( { git diff --name-only "$base"...HEAD; git diff --name-only; git diff --name-only --cached; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u)
echo "agent-check: comparing against $base ($(echo "$changed" | grep -c . ) changed files)"
err() { echo "  [FAIL] $*"; fail=1; }
# 1. Secrets: obvious private key / token material in changed files.
for f in $changed; do
  [ -f "$f" ] || continue
  case "$f" in *.lock|package-lock.json|specifications/test-vectors/*|scripts/agent-check.sh) continue;; esac
  if grep -nE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|sk-ant-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}' "$f" >/dev/null; then err "possible secret in $f"; fi
done
# 2. unsafe only allowed in the FFI crate.
for f in $(echo "$changed" | grep -E '\.rs$' | grep -v '^crates/meshcore-ffi/' || true); do
  [ -f "$f" ] && grep -nE '^\s*unsafe\s|unsafe \{' "$f" >/dev/null && err "unsafe code outside meshcore-ffi: $f"
done
# 3. Weakened gates: ignored tests or disabled lints added.
if git diff "$base"...HEAD -- '*.rs' 2>/dev/null | grep -E '^\+.*(#\[ignore\]|allow\(clippy::all\)|allow\(warnings\))' >/dev/null; then err "new #[ignore]/blanket allow added; justify in PR"; fi
# 4. Protocol changes must update test vectors and spec together.
if echo "$changed" | grep -q '^crates/meshcore-proto/src/'; then
  echo "$changed" | grep -qE '^specifications/' || echo "  [warn] proto source changed without specification/test-vector change; confirm wire format unchanged"
fi
# 5. State files present.
for f in docs/agent-state/{CURRENT,NEXT,PHASES,BLOCKERS,SESSION_LOG,DECISIONS}.md; do [ -f "$f" ] || err "missing $f"; done
# 6. Rust formatting (fast; catches edits made after the last `cargo fmt`).
if command -v cargo >/dev/null 2>&1; then
  cargo fmt --all -- --check >/dev/null 2>&1 || err "cargo fmt --check fails (run: make fmt)"
else
  err "cargo not found: cannot check formatting"
fi
[ $fail -eq 0 ] && echo "agent-check: passed" || echo "agent-check: FAILED"
exit $fail
