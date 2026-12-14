# 0009. Independent TypeScript implementation
- **Status:** Accepted · **Date:** 2026-12-14
## Context
The protocol must not be defined by Rust structs; browsers must be supported.
## Options considered
Compile Rust to wasm; independent TS implementation.
## Decision
`sdks/typescript` re-implements MDCBOR, op validation, engine semantics and the Noise XX client using audited `@noble/*` primitives, verified against shared vectors and live sessions with the Rust peer.
## Consequences
Two implementations to maintain; vectors and interop tests are mandatory gates. Discrepancies are spec bugs to be resolved in the spec first.
