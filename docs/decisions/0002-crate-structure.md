# 0002. Seven crates instead of twelve
- **Status:** Accepted · **Date:** 2026-12-14
## Context
The directive suggested 12 crates (identity, crypto, protocol, networking, discovery, replication, storage, workspace, sync, files, access-control, core). Many of those are tightly coupled (identity/crypto/protocol; replication/workspace/access-control/sync semantics) and would create cyclic pressure and boilerplate.
## Options considered
12 fine-grained crates; 1 monolith; 7 crates split by I/O boundary.
## Decision
`meshcore-proto` (codec, types, identity, signatures, limits — pure), `meshcore-engine` (ingest rules, ACL, CRDT materialisation — pure), `meshcore-store` (SQLite, blobs), `meshcore-net` (transports, sessions, discovery), `meshcore` (public Node API), `meshcore-ffi`, `meshcore-cli`. Discovery and file transfer are modules of `net`; workspace/access-control/sync semantics live in `engine`.
## Consequences
Pure crates compile to wasm/mobile without I/O deps. Modules can be split later if a boundary proves independent.
