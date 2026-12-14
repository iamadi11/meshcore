# Security review checklist

- [ ] Every peer-supplied length/count is bounded before allocation.
- [ ] No `unwrap`/`expect`/indexing that can panic on peer input; no recursion on peer-controlled depth beyond limits.
- [ ] Signatures: domain-separated, strict verification, verified *before* any state change.
- [ ] Authorization checked against the causal past (not current state) at ingest; sync access against current role.
- [ ] Handshake: identity proof verified against the actual remote static key; expected PeerId compared when known.
- [ ] Timeouts on every network await; bounded channels/queues.
- [ ] No key material, plaintext payloads or tickets in logs/errors.
- [ ] Files with secrets created with restrictive permissions; temp files atomically renamed.
- [ ] New dependencies evaluated (dependency-evaluation skill); lockfiles updated.
- [ ] Negative tests exist for each validation rule touched.
- [ ] Spec, threat model and limitations updated if guarantees changed.
