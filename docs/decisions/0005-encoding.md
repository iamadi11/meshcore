# 0005. MDCBOR encoding, CDDL schema, cross-language vectors
- **Status:** Accepted · **Date:** 2026-12-14
## Context
Signed, content-addressed ops need a single byte encoding in every language.
## Options considered
Protobuf; JSON (+canonicalisation); CBOR deterministic subset.
## Decision
MDCBOR (protocol §1): no floats/tags/indefinite lengths, shortest ints, safe-integer range, sorted text-only map keys, depth/size limits. Implemented independently in Rust and TS (small codecs, no third-party CBOR library) and checked against `specifications/test-vectors/`.
## Consequences
Strict decoders double as malleability defence. Integer range limited to ±(2^53−1); HLC uses `ms*1024+counter` to fit.
