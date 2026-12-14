---
name: p2p-networking
description: MeshCore networking knowledge — Noise XX sessions, framing, sync exchange, discovery, NAT realities, browser constraints. Use when touching crates/meshcore-net or sdks/typescript/src/net.
---
# P2P networking
- Spec: `specifications/protocol/meshcore-protocol.md` §Transport, §Session, §Sync.
- Strategy and honest limits: `docs/architecture/networking.md` (direct TCP/WS, LAN discovery, manual tickets; no NAT traversal guarantee; browsers cannot accept inbound connections).
- Every read is bounded (frame ≤ 65535, message ≤ 1 MiB) and every await on the network has a timeout.
- Identity is proven by an Ed25519 signature over the Noise static key inside the handshake; always compare against the expected peer id when one is known.
- Tests: real sockets on 127.0.0.1 with ephemeral ports; chaos tests via `tests/chaos` proxy.
