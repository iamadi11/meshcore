---
name: interoperability-testing
description: Run and extend MeshCore cross-language tests — test vectors, state vectors, and live Rust<->TypeScript sessions. Use after protocol, engine or networking changes.
---
# Interoperability testing
1. Vectors: `cargo run -p meshcore-engine --example gen_vectors` then `cd sdks/typescript && npm test` (conformance suite reads `specifications/test-vectors/`).
2. Live: `make test-interop` starts a native `meshcore` peer and runs the TS peer against it over WebSocket (Noise), verifying bidirectional sync and convergence.
3. Add a vector for every bug found in cross-language behaviour.
