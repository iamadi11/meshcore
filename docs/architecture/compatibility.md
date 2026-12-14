# Compatibility matrix (evidence-based)

Only rows with evidence are "supported". CI workflows exist for more targets but have never run (B-1).

| Component | Platform | Status | Evidence |
|---|---|---|---|
| Rust core + CLI | Linux x86_64 | tested | `cargo test --workspace` in bootstrap environment |
| Rust core | macOS, Windows | unverified | CI matrix defined, not executed |
| proto + engine | wasm32, Android (check only) | unverified | CI `cross-compile` job defined, not executed |
| C ABI | Linux x86_64 (gcc) | see `make -C crates/meshcore-ffi/tests` | |
| Swift / Kotlin bindings | — | not implemented | no Swift toolchain in environment; Kotlin pending |
| TypeScript SDK | Node 22 | see `make test-ts` | |
| TypeScript SDK | Chromium (Playwright) | see demo e2e | |
| Firefox / Safari | — | unverified | |
