---
name: cross-platform-sdk
description: MeshCore SDK conventions for the Rust API, C ABI (JSON-call design), and TypeScript SDK. Use when changing public APIs or bindings.
---
# Cross-platform SDK
- C ABI: opaque handle + `mc_call(handle, method, json)`; strings are UTF-8, caller frees with `mc_string_free`; no panics cross the boundary (`catch_unwind`). Header: `crates/meshcore-ffi/include/meshcore.h` — update with every export and run the C test (`make -C crates/meshcore-ffi/tests`).
- TS SDK: ES modules, no Node-only APIs in `src/` except under `src/node/`.
- Same method names and JSON shapes across C ABI, TS SDK and CLI REPL (`docs/development/api.md`).
- Do not claim a platform until it builds and tests in CI (`docs/architecture/compatibility.md`).
