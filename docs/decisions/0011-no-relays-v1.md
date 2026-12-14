# 0011. No relays or NAT traversal in v1
- **Status:** Accepted · **Date:** 2026-12-14
## Context
Relays/rendezvous improve reachability but risk becoming mandatory infrastructure.
## Options considered
Ship a MeshCore relay service; support third-party/user relays; none in v1.
## Decision
None in v1. Supported: LAN, direct addresses, user-provided VPNs. Any future relay must forward only opaque Noise traffic, be optional and replaceable, and require a new ADR.
## Consequences
Peers behind separate NATs cannot connect without user-provided connectivity — documented prominently.
