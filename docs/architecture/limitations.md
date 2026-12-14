# Known limitations (honest list)

- **Connectivity:** see [networking.md](networking.md). No NAT traversal, no relays, no browser↔browser.
- **Encryption at rest:** none. Local SQLite/IndexedDB data is plaintext. Use OS disk encryption.
- **Owner key:** the workspace id is bound to the owner's key; it cannot be rotated. Losing the owner
  device means no one can grant admin anymore (admins can still manage writers/readers).
- **Multi-device users:** each device is a separate peer identity; there is no "user" grouping yet.
- **Revocation:** cannot retract data already replicated; concurrent offline edits by a revoked writer
  are discarded (semantics §5). A peer that loses access is sent only the `member` op that revokes
  it; if that op depends on ops the peer never received, the peer cannot apply it and keeps
  believing it has access until it reconnects to someone who serves it (its writes are still
  rejected by everyone else).
- **Equivocation:** a writer that signs two different ops with the same sequence number splits
  peers: each side keeps the fork it saw first and rejects the other, and ops built on the other
  fork are never applied there. Resync stops after 5 fruitless rounds per session; the remedy is
  for an admin to revoke the compromised key.
- **History compaction:** op logs grow forever; new members download full history. There are no
  snapshots yet: startup replays the whole local log.
- **Scale:** materialisation is recomputed when membership changes; benchmarked at 2×10⁴ ops
  (see `benchmarks/BASELINE.md`). Larger workspaces are untested. The TypeScript SDK verifies
  signatures at ~0.9 ms/op in Node, so loading 10⁴ ops takes ~9 s.
- **Rate limiting:** connection, handshake, size and buffer limits only; no per-peer throughput
  quotas and no per-peer connection cap.
- **Platforms:** see [compatibility.md](compatibility.md): Linux x86_64 tested, aarch64 Linux tested
  under emulation, wasm32 builds; macOS, Windows, iOS, Android, Firefox and Safari unverified.
- **Audit:** no external security audit.
