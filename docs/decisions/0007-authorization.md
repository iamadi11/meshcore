# 0007. Authorization evaluated in the causal past; revocation wins
- **Status:** Accepted · **Date:** 2026-12-14
## Context
Without a central server there is no global "now" to check permissions against; peers must agree deterministically.
## Options considered
Check against receiver's current state (non-deterministic); causal-past only (revoked peers can backdate); causal-past + revocation-wins for concurrent data ops; consensus (requires quorum/availability).
## Decision
Validity uses role in the op's causal past; data ops concurrent with a valid downgrade of their author below writer are ineffective (semantics §3–5). Concurrent membership changes resolve to the most restrictive role.
## Consequences
Deterministic convergence including revocation. Honest offline edits concurrent with a revocation are discarded. Grants by a later-revoked admin persist (non-transitive).
