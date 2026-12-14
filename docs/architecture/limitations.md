# Known limitations (honest list)

- **Connectivity:** see [networking.md](networking.md). No NAT traversal, no relays, no browser↔browser.
- **Encryption at rest:** none. Local SQLite/IndexedDB data is plaintext. Use OS disk encryption.
- **Owner key:** the workspace id is bound to the owner's key; it cannot be rotated. Losing the owner
  device means no one can grant admin anymore (admins can still manage writers/readers).
- **Multi-device users:** each device is a separate peer identity; there is no "user" grouping yet.
- **Revocation:** cannot retract data already replicated; concurrent offline edits by a revoked writer
  are discarded (semantics §5).
- **History compaction:** op logs grow forever; new members download full history. There are no
  snapshots yet: startup replays the whole local log.
- **Scale:** materialisation is recomputed when membership changes; tested for workspaces of
  ~10⁴–10⁵ ops (see `benchmarks/BASELINE.md`), not millions.
- **Rate limiting:** connection and size limits only; no per-peer throughput quotas.
- **Platforms:** only Linux x86_64 is built and tested in this environment; see [compatibility.md](compatibility.md).
- **Audit:** no external security audit.
