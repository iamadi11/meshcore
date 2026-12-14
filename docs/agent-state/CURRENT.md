# Current state (2026-12-14)

- **Phases 0–6 and the Phase 8 tooling are merged into `dev`** (merge commit 9456485), after three
  independent review rounds (final APPROVE at 326e1c5; delta review APPROVE for 326e1c5..43c9ea4).
- Rust core (7 crates) + CLI: 54 tests incl. chaos proxy, multi-process crash/restart, LAN
  multicast, vector conformance. aarch64 tests pass under qemu; wasm32 proto+engine builds.
- C ABI + C test (ASan clean); Kotlin/JVM binding (JNA, 3 tests); Swift not implemented (no toolchain).
- TypeScript SDK (independent implementation): 47 tests; Rust↔TS interop over WebSocket+Noise passes locally.
- Security: `make security` passes locally; the `security` workflow passed on GitHub for 9456485.
- **GitHub remote exists** (`github.com/iamadi11/meshcore`) and CI has now executed. First `ci` run
  on `dev` (9456485, run 49292191651): 13 jobs passed, 2 failed, `interop` skipped:
  - `rust-test (macos-15)`: `crates/meshcore/tests/lan.rs` timed out (no LAN multicast discovery
    within 30 s) — see B-2.
  - `demo-web`: `apps/demo-web` does not exist on `dev` yet; it arrives with PR #1.
  - `interop`: skipped because it needs `rust-test`, which failed on macOS.
- Phase 7 demo web app: complete on `feature/demo-web`, open as PR #1 into `dev` (not merged).
- Phase 8: quickstart, release-check script, checklist, CHANGELOG, compatibility matrix done.
