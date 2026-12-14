# 0003. Noise XX over TCP and WebSocket; libp2p deferred
- **Status:** Accepted · **Date:** 2026-12-14
## Context
Need authenticated encryption between peers, implementable in any language and in browsers, without infrastructure.
## Options considered
libp2p (full stack); QUIC/TLS; Noise XX over TCP + WebSocket; WebRTC.
## Decision
`Noise_XX_25519_ChaChaPoly_BLAKE2s` with Ed25519 identity proofs over the Noise static key, length-prefixed on TCP and one-message-per-frame on WebSocket. libp2p may later be added as an optional transport adapter.
## Consequences
Small, auditable surface; second implementation (TS) feasible. No NAT traversal (documented in networking.md). Browser peers must dial native peers.
