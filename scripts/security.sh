#!/usr/bin/env bash
# Security gate: dependency policy, secret scan, negative/fuzz tests. Missing tools FAIL loudly
# unless ALLOW_MISSING_TOOLS=1, in which case they are reported as NOT RUN (never as passed).
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0; notrun=()
step() { echo; echo "== $1"; }
step "cargo-deny (advisories, licenses, bans, sources)"
if command -v cargo-deny >/dev/null; then cargo deny --log-level error check advisories bans licenses sources || fail=1
else notrun+=("cargo-deny"); fi
step "secret scan"
if command -v gitleaks >/dev/null; then gitleaks git . --redact --exit-code 1 || fail=1
else
  echo "gitleaks missing; running built-in pattern scan over tracked files (weaker than gitleaks)"
  if git ls-files -z | xargs -0 grep -nIE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|sk-ant-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}' -- ':!scripts/*' ':!.claude/hooks/*' 2>/dev/null; then fail=1; echo "possible secrets found"; else echo "no matches"; fi
  notrun+=("gitleaks")
fi
step "npm audit (production deps)"
if [ -f sdks/typescript/package-lock.json ]; then (cd sdks/typescript && npm audit --omit=dev --audit-level=moderate) || fail=1; fi
step "negative security tests + bounded decoder fuzzing"
cargo test --locked --workspace security -- --quiet || fail=1
PROPTEST_CASES=${PROPTEST_CASES:-5000} cargo test --release --locked -p meshcore-proto --test fuzz_decode -- --quiet || fail=1
step "hook guard regression tests"
scripts/test-hooks.sh || fail=1
echo
if [ ${#notrun[@]} -gt 0 ]; then
  echo "NOT RUN: ${notrun[*]}"
  [ "${ALLOW_MISSING_TOOLS:-0}" = 1 ] || { echo "security: FAILED (missing tools; set ALLOW_MISSING_TOOLS=1 to report-only)"; exit 1; }
fi
[ $fail -eq 0 ] && echo "security: passed (see NOT RUN list above, if any)" || { echo "security: FAILED"; exit 1; }
