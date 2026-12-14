# Execution ledger

| Task | Branch | Commit(s) | Agent | Tests (local) | CI | Review | Merge |
|---|---|---|---|---|---|---|---|
| Phase 0–3 bootstrap, AI OS, CI | phase0-3, fix/hook-fixture-secrets | 57426ca (dev) | orchestrator | hook tests 17/17, agent-check | first run on dev 9456485 | self only (early phase) | dev |
| T-4 specs, ADRs, threat model | docs/phase4-specs | 0cd39d6 | orchestrator | check-docs | — | independent: approved after fixes | dev (9456485) |
| T-5 codec/engine/store/net/node | feature/phase5-core | 86c045b..a875f1b | orchestrator | 43 Rust tests | — | independent: REQUEST CHANGES → fixed | dev (9456485) |
| T-6.1 TypeScript SDK | feature/ts-sdk | 8632865..b7c67e3 | general-purpose (TS) | 47 TS tests | — | orchestrator re-ran + independent | merged into feature/c-abi (227290a) |
| T-6.2 C ABI | feature/c-abi | ece9f56 | orchestrator | 3 Rust + C test, ASan | — | independent: approved | dev (9456485) |
| T-6.3 interop | feature/c-abi | 455df21 | orchestrator | interop 1/1 (×3) | — | independent: "real, not vacuous" | dev (9456485) |
| Review fixes round 1 | feature/c-abi | 626c9d2 | orchestrator | 53 Rust, 47 TS | — | re-review: 7/7 fixed | dev (9456485) |
| Platforms (wasm32, aarch64 qemu) | feature/c-abi | 7e34327 | orchestrator | aarch64 44 tests (qemu) | job defined | final review: ok | dev (9456485) |
| T-6.4 Kotlin/JVM binding | feature/c-abi | eba2a0f | orchestrator | Kotlin 3/3 | job defined | final review: ok | dev (9456485) |
| Review fixes round 2 | feature/c-abi | 326e1c5 | orchestrator | 54 Rust, 47 TS, interop | — | final: APPROVE | dev (9456485) |
| Phase 8 docs/tooling + Low fixes | feature/c-abi | 2d0d0b7, 68bfaa2, 43c9ea4 (+a7e2d2f, 8c68670 trivial) | orchestrator | make verify, security, docs | — | delta review: APPROVE (326e1c5..43c9ea4) | dev (9456485) |
| T-7.1 demo web app | feature/demo-web | bedd024..c76f924 | general-purpose (frontend) | unit + Playwright e2e | demo-web passes on PR #1 | — | dev (a7674ed, PR #1) |
| First GitHub CI on dev | dev | 9456485 | — | — | ci: 13 pass, 2 fail (macos-15 LAN test B-2; demo-web absent until PR #1), interop skipped; security: pass | — | — |
