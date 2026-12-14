#!/usr/bin/env bash
# Release-readiness ASSESSMENT. It never tags, publishes, pushes or merges anything.
# Exit 0 only if every criterion is met; otherwise prints why and exits 1.
# Releasing additionally requires explicit human authorisation (see docs/operations/release-checklist.md).
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
ok()   { echo "  [ok]   $*"; }
bad()  { echo "  [FAIL] $*"; fail=1; }
run()  { # run "<label>" cmd... : records pass/fail with the real exit code (no pipelines)
  local label=$1; shift
  local log; log=$(mktemp)
  if "$@" >"$log" 2>&1; then ok "$label"; else bad "$label (see output below)"; tail -20 "$log" | sed 's/^/         /'; fi
  rm -f "$log"
}

version=$(grep -m1 '^version' Cargo.toml | sed -E 's/.*"(.*)".*/\1/')
echo "MeshCore release check for v$version"

echo "Repository"
[ -z "$(git status --porcelain)" ] && ok "working tree clean" || bad "working tree has uncommitted changes"
grep -q "^## \[$version\]" CHANGELOG.md 2>/dev/null && ok "CHANGELOG has a [$version] section" \
  || bad "CHANGELOG.md has no '## [$version]' section (only Unreleased?)"
if [ ! -f docs/agent-state/BLOCKERS.md ]; then
  bad "docs/agent-state/BLOCKERS.md missing (cannot assess blockers)"
elif grep -A100 '^## Active' docs/agent-state/BLOCKERS.md | grep -q '^### '; then
  bad "active blockers in docs/agent-state/BLOCKERS.md"
else ok "no active blockers"; fi
if git remote get-url origin >/dev/null 2>&1; then ok "git remote configured"; else bad "no git remote: CI has never run (B-1)"; fi
[ -n "${RELEASE_CI_RUN_URL:-}" ] && ok "CI run recorded: $RELEASE_CI_RUN_URL" \
  || bad "no green CI run recorded (set RELEASE_CI_RUN_URL to the passing run for this commit)"

echo "Gates"
run "cargo fmt --check" cargo fmt --all -- --check
run "cargo clippy -D warnings" cargo clippy --workspace --all-targets --locked -- -D warnings
run "cargo test --workspace" cargo test --workspace --locked
run "TypeScript SDK (typecheck + tests)" make -s test-ts
run "Rust<->TS interop" scripts/interop.sh
run "C ABI test" make -s -C crates/meshcore-ffi/tests
run "test vectors regenerate identically" bash -c 'cargo run -q --locked -p meshcore-engine --example gen_vectors >/dev/null && git diff --exit-code -- specifications/test-vectors'
run "security checks" scripts/security.sh
run "docs links" scripts/check-docs.sh
run "agent-check" scripts/agent-check.sh

echo
if [ $fail -eq 0 ]; then
  echo "release-check: all criteria met. A release still requires explicit human authorisation."
else
  echo "release-check: NOT READY"
fi
exit $fail
