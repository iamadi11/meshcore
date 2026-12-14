# Current state (2026-12-14)

- **Phases 0–6 complete locally**, independently reviewed (three review rounds; final APPROVE for
  `feature/c-abi` at 326e1c5, delta review of later commits pending/see LEDGER).
- Rust core (7 crates) + CLI: 54 tests incl. chaos proxy, multi-process crash/restart, LAN
  multicast, vector conformance. aarch64 tests pass under qemu; wasm32 proto+engine builds.
- C ABI + C test (ASan clean); Kotlin/JVM binding (JNA, 3 tests); Swift not implemented (no toolchain).
- TypeScript SDK (independent implementation): 47 tests; Rust↔TS interop over WebSocket+Noise passes.
- Security: `make security` passes (cargo-deny, gitleaks over history, npm audit, negative tests, fuzz).
- Phase 7 demo web app: in progress on `feature/demo-web` (worktree `../meshcore-worktrees/demo-web`).
- Phase 8: quickstart, release-check script, checklist, CHANGELOG, compatibility matrix done.
- Branch `feature/c-abi` (stacked on `feature/phase5-core` ← `docs/phase4-specs`) holds all of the
  above; not yet merged into `dev`. No GitHub remote (B-1): CI has never executed.
