# 0006. Per-device Ed25519 identities; self-certifying workspace ids
- **Status:** Accepted · **Date:** 2026-12-14
## Context
Need stable peer identity without a central authority, and workspace ownership that cannot be forged.
## Options considered
User accounts on a server (violates constraints); per-user keys synced across devices; per-device keys.
## Decision
Each device has an Ed25519 key (PeerId = public key). WorkspaceId = H(domain ‖ owner key ‖ nonce), so the genesis author is provably the owner.
## Consequences
No key rotation for the owner and no multi-device user grouping in v1 (limitations.md). Future: delegation certificates for device groups and owner succession.
