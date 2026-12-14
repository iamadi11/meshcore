#!/usr/bin/env bash
# Cross-implementation interop: Rust native node (separate process) <-> TypeScript SDK.
# Fails (non-zero) if any prerequisite is missing: never reports success without running.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v node >/dev/null || { echo "interop: node not found" >&2; exit 1; }
cargo build --locked -p meshcore-cli
if [ ! -d sdks/typescript/node_modules ]; then (cd sdks/typescript && npm ci --no-audit --no-fund); fi
MESHCORE_BIN="${CARGO_TARGET_DIR:-$PWD/target}/debug/meshcore" node --experimental-strip-types --no-warnings --test tests/interop/*.test.ts
