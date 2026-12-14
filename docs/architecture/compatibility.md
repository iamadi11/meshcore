# Compatibility matrix (evidence-based)

"Tested" means the named command was run and passed in the recorded environment. CI workflows
exist for more targets but have **never run** (no GitHub remote yet, blocker B-1); they are
listed as "defined, not executed". Environment for local evidence: Linux x86_64 container,
rustc 1.97.0, Node 22.23.5, OpenJDK 21, Gradle 8.14.3, Chromium (Playwright 1.63.0).

| Component | Platform | Status | Evidence |
|---|---|---|---|
| Rust core + CLI (all crates) | Linux x86_64 | **tested** | `cargo test --workspace` (54 tests incl. chaos, multi-process, LAN multicast) |
| proto, engine, store, net | Linux aarch64 | **tested under emulation** | `cargo test --target aarch64-unknown-linux-gnu` via qemu-user (44 tests incl. vector conformance) |
| proto + engine | wasm32-unknown-unknown | **builds** (check only) | `cargo check --target wasm32-unknown-unknown -p meshcore-proto -p meshcore-engine` |
| proto + engine | Android aarch64 | **unverified** | needs the Android NDK (not reachable here); CI job defined, not executed |
| Rust core | macOS, Windows | **unverified** | CI matrix defined, not executed |
| C ABI | Linux x86_64 (gcc) | **tested** | `make -C crates/meshcore-ffi/tests` (two nodes sync over TCP); clean under ASan/UBSan/LSan |
| C ABI | iOS (aarch64-apple-ios) | **unverified** | CI `ios-check` defined, not executed (no macOS here) |
| Kotlin binding | JVM 21 on Linux x86_64 | **tested** | `make test-kotlin` (3 tests incl. two nodes syncing) |
| Kotlin binding | Android | **unverified** | needs NDK-built libraries packaged per ABI |
| Swift binding | — | **not implemented** | no Swift toolchain available; the C header is the intended integration point |
| TypeScript SDK | Node 22 | **tested** | `make test-ts` (47 tests incl. all conformance vectors) |
| Rust ↔ TypeScript | Node 22 ↔ native over `ws://` | **tested** | `make test-interop` (sync, concurrent edits, blobs both ways, ACL, revocation) |
| TypeScript SDK | Chromium | see demo e2e | `apps/demo-web` `npm run e2e` (Playwright) |
| TypeScript SDK | Firefox, Safari | **unverified** | not run |

Wire compatibility: protocol v1 only (`hello.versions = [1]`). Both implementations pass the same
vectors in `specifications/test-vectors/`; see `specifications/protocol/meshcore-protocol.md` §7
for the versioning rules.
