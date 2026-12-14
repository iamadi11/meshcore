---
name: protocol-change
description: Change the MeshCore wire protocol safely across Rust and TypeScript with spec, CDDL, test vectors and compatibility rules. Use for any change to message/op encoding or semantics.
---
# Protocol change
1. ADR describing the change and compatibility impact (`create-adr`).
2. Update `specifications/protocol/*.md` and `specifications/schemas/meshcore.cddl`.
3. Implement in `crates/meshcore-proto` (and engine if semantic).
4. Regenerate vectors: `cargo run -p meshcore-engine --example gen_vectors` (writes `specifications/test-vectors/`). Review the vector diff.
5. Implement in `sdks/typescript`; `npm test` must pass the conformance suite.
6. Add negative vectors (must-reject inputs).
7. `make test-interop`.

**Compatibility rules:** unknown map keys in ops are rejected (ops are signed; strictness avoids malleability); new op kinds require a protocol version bump negotiated in `hello`. Never reuse a removed field name with new meaning.
