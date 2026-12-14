---
name: distributed-systems
description: MeshCore replication semantics — causal DAG, per-author chains, version vectors, authorization in causal past, revocation-wins. Use when touching ingest, sync selection, or ACL semantics.
---
# Distributed systems
Read `specifications/protocol/semantics.md` first. Invariants to preserve:
1. Materialised state is a pure function of the set of valid ops (order/duplicate independent).
2. Ops are stored only after all deps; storage order is a topological order.
3. Per-author chains are linear (`seq` contiguous, prev dep required); equivocation is rejected and reported.
4. Authorization is evaluated in the op's causal past; data ops concurrent with a revocation of their author are ineffective.
Test with permutations of op delivery order and duplicated delivery; compare against state vectors.
