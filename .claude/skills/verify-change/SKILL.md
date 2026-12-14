---
name: verify-change
description: Verify a MeshCore change before review/integration — run the relevant and then the full required checks, and record real results. Use before asking for review or merging.
---
# Verify a change
1. Relevant first: tests for touched crates/packages.
2. Full gate: `make verify` (fmt-check, clippy -D warnings, Rust tests, TS typecheck+tests, agent-check).
3. If protocol/engine/net touched: `make test-interop`.
4. If security-relevant: `make security`.
5. Record exact commands + pass/fail counts in the handoff and the LEDGER row.

**Never** mark a check passed that did not run; if a tool is missing, say "not run: <reason>".
