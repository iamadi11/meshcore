---
name: dependency-evaluation
description: Evaluate whether to add a new dependency to MeshCore (provenance, maintenance, license, size, security, alternatives). Use before adding any crate or npm package.
---
# Dependency evaluation
Answer in the PR description (and ADR if architectural):
- Need: what breaks without it? Can std / an existing dep do it?
- Provenance: official repo, publisher, download volume, signed releases?
- Maintenance: last release, open security issues, bus factor.
- License: must be permissive and compatible (see `deny.toml`).
- Footprint: transitive deps (`cargo tree -p <dep>`), build time, wasm/mobile compatibility.
- Security: unsafe usage, audit history.
Policy: `docs/engineering/dependency-policy.md`. Pin via lockfiles; runtime deps need stronger justification than dev deps.
