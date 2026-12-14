# 0004. Spec-first signed op DAG with LWW records and RGA text
- **Status:** Accepted · **Date:** 2026-12-14
## Context
Replication must be language-independent, integrate authorization (signed authors, roles, revocation) and be verifiable across implementations.
## Options considered
Automerge; Yjs/yrs; custom op-based engine.
## Decision
Custom engine per `specifications/protocol/semantics.md`: per-author signed chains in a causal DAG, version-vector sync, LWW-per-field records with remove-wins deletion, RGA text, state as a pure function of the op set.
## Consequences
We own CRDT correctness: mandatory permutation property tests and cross-language state vectors. Text performance is adequate for documents, not tuned for huge files.
