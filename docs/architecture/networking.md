# Networking strategy

## What works today (v1)
| Scenario | Mechanism | Direct? |
|---|---|---|
| Same machine / same LAN | TCP dial; optional UDP multicast LAN beacons | yes |
| Public IP or port-forwarded peer | TCP dial via ticket address | yes |
| Browser ↔ native peer it can reach | WebSocket (`ws://localhost` or `wss://` with a certificate) | yes (browser always dials) |
| Both peers behind NAT, different networks | **not supported** without user-provided connectivity (VPN such as WireGuard/Tailscale, port forwarding) | — |
| Browser ↔ browser | **not supported** in v1 (needs WebRTC + signalling exchange) | — |

## Honest limits
- No NAT traversal guarantee exists for a strictly serverless system: symmetric NAT and CGNAT
  defeat hole punching, and hole punching itself needs a rendezvous. MeshCore v1 does not attempt it.
- Browsers cannot listen for connections or open raw sockets; `https` pages may only open `wss://`
  (browsers exempt `localhost`). A browser therefore needs a reachable native peer.
- Connectivity diagnostics: `meshcore status` and the SDK's `connections()` report each peer's state,
  last error, and whether the failure was dial, handshake, identity mismatch or authorisation.

## Future, optional (not implemented)
- WebRTC data channels with manual (copy-paste/QR) SDP exchange for browser↔browser.
- QUIC transport (better NAT behaviour, multiplexing).
- User-operated relays: forward opaque Noise traffic only; never store or authorise workspace data.
  Must be replaceable and off by default. Requires an ADR.
