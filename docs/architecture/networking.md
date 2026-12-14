# Networking strategy

## What works today (v1)
| Scenario | Mechanism | Direct? |
|---|---|---|
| Same machine / same LAN | TCP dial; optional UDP multicast LAN beacons | yes |
| Public IP or port-forwarded peer | TCP dial via ticket address | yes |
| Browser ↔ native peer it can reach | WebSocket `ws://` (the native node serves plain `ws://` only; browsers allow it to `localhost` and from `http://` pages) | yes (browser always dials) |
| Both peers behind NAT, different networks | **not supported** without user-provided connectivity (VPN such as WireGuard/Tailscale, port forwarding) | — |
| Browser ↔ browser | **not supported** in v1 (needs WebRTC + signalling exchange) | — |

## Honest limits
- No NAT traversal guarantee exists for a strictly serverless system: symmetric NAT and CGNAT
  defeat hole punching, and hole punching itself needs a rendezvous. MeshCore v1 does not attempt it.
- Browsers cannot listen for connections or open raw sockets; `https` pages may only open `wss://`
  (browsers exempt `localhost`). A browser therefore needs a reachable native peer.
- The native node does **not** terminate TLS (`wss://` is rejected by its address parser). An
  `https` deployment would need a user-run TLS terminator in front of the native peer; that is
  outside MeshCore today. Session security does not depend on TLS (Noise XX end to end).
- LAN discovery beacons trigger at most one dial per peer per 30 s and 16 dials per minute in
  total (beacons are unauthenticated and replayable).
- Connectivity diagnostics: `meshcore status` and the SDK's `connections()` report each peer's state,
  last error, and whether the failure was dial, handshake, identity mismatch or authorisation.

## Future, optional (not implemented)
- WebRTC data channels with manual (copy-paste/QR) SDP exchange for browser↔browser.
- QUIC transport (better NAT behaviour, multiplexing).
- User-operated relays: forward opaque Noise traffic only; never store or authorise workspace data.
  Must be replaceable and off by default. Requires an ADR.
