# Testing strategy

| Layer | Where | What | Command |
|---|---|---|---|
| Unit | in-module `#[cfg(test)]`, `sdks/typescript/test/*.test.ts` | codec, validation rules, CRDT invariants | `cargo test -p <crate>`, `npm test` |
| Property / fuzz | `crates/meshcore-proto/tests/fuzz_decode.rs`, engine `convergence` tests | random bytes never panic; encode∘decode = id; any delivery order/duplication converges | `make fuzz` |
| Conformance | `specifications/test-vectors/` | both implementations decode/encode/hash/sign/validate/materialise identically | `make test-ts` |
| Integration | `crates/*/tests/` | store + engine + net over real sockets, restart/recovery | `make test-rust` |
| Multi-process | `crates/meshcore-cli/tests/` | independent OS processes sync, restart, converge | `make test-rust` |
| Interop (live) | `scripts/interop.sh` | Rust peer ↔ TypeScript peer over WebSocket+Noise | `make test-interop` |
| Chaos | `tests/chaos` (fault-injecting TCP proxy) | resets, latency, truncated frames, reconnection | `cargo test -p meshcore --test chaos` |
| Security / negative | tests named `security_*` | malformed input, forged signatures, unauthorised ops, replay, oversize | `make security` |
| Performance | `meshcore bench` | ingest, materialise, sync throughput | `make benchmark` |
| E2E UI | `apps/demo-web/tests` | browser demo syncing with a native peer (Playwright) | `cd apps/demo-web && npm run e2e` |

Rules: no fixed sleeps without bounded polling; failing seeds are logged; every bug gets a regression test;
unexecuted suites are reported as "not run", never as passing.
