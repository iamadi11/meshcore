# Changelog

All notable changes are recorded here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
MeshCore is pre-release; nothing has been published.

## [Unreleased]

### Added
- Protocol v1 specification, semantics, CDDL schema and deterministic test vectors (CBOR,
  crypto, ops, state, messages).
- Rust core: MDCBOR codec, Ed25519 identities with domain-separated strict signatures, signed
  per-author op chains, causal ingest with authorization in the causal past and revocation-wins,
  LWW records with remove-wins deletion, RGA text, SQLite persistence, Noise XX sessions over
  TCP and WebSocket, sync with flow-controlled backlog streaming, LAN multicast discovery,
  blobs, reconnection with backoff.
- `meshcore` CLI (JSON-lines REPL, one-shot calls, benchmarks).
- C ABI (`meshcore-ffi`) with header and C test; Kotlin/JVM binding over it.
- Independent TypeScript SDK (browser + Node) passing the same vectors; Rust↔TS interop test.
- AI engineering operating system: AGENTS.md, Claude/Cursor configuration, specialist agents,
  skills, hooks, state files, context packs, CI and security workflows (CI not yet executed).

### Security
- Pending-op buffer admission and quotas, resync backoff, handshake caps, LAN dial limits and
  other DoS hardening from two independent review rounds (see `docs/security/threat-model.md`).

### Known limitations
- No NAT traversal, relays, or browser↔browser connections; browsers need a reachable native
  peer. No encryption at rest. No history compaction. Not externally audited.
  See `docs/architecture/limitations.md`.
