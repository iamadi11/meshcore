---
name: rust-development
description: MeshCore Rust conventions — errors, limits, async, testing, clippy. Use when writing or reviewing Rust in crates/.
---
# Rust development
- Errors: `thiserror` enums per crate; no panics on peer input; `unwrap`/`expect` only on proven invariants with a comment.
- Pure logic (proto, engine) has no I/O and no async; I/O lives in store/net/meshcore.
- Async: tokio; every spawned task has an owner and a shutdown path; channels are bounded.
- Limits are constants in `meshcore_proto::limits`; reuse them, don't hard-code numbers.
- Tests: unit tests in-module; integration in `crates/<c>/tests/`; property tests with `proptest` for codecs and convergence.
- Commands: `cargo test -p <crate>`, `cargo clippy -p <crate> --all-targets -- -D warnings`.
