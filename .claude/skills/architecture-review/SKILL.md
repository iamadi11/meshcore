---
name: architecture-review
description: Review a proposed MeshCore design change against architectural constraints and existing ADRs. Use before changing crate boundaries, public APIs, protocol layering, or adding infrastructure.
---
# Architecture review
Check the proposal against the hard constraints in `docs/architecture/overview.md#constraints`:
no mandatory MeshCore-operated service, no central source of truth, language-independent protocol,
browser + native support, embeddability, small dependency footprint.
Then: consistency with existing ADRs (`docs/agent-state/DECISIONS.md`), failure modes
(`docs/architecture/failure-modes.md`), security impact, migration/compat cost.
Output: accept / accept-with-changes / reject, and whether a new ADR is required.
