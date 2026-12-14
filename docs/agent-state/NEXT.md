# Next task

**Task:** Make `ci` green on `dev` — diagnose and fix the macOS LAN multicast failure (B-2)
**Acceptance:** `rust-test (macos-15)` passes `crates/meshcore/tests/lan.rs` on GitHub without
skipping or weakening the test; `interop` runs and passes; `demo-web` passes once PR #1 is merged.
**Verify:** GitHub Actions `ci` run on `dev` is fully green; `make verify` locally.
