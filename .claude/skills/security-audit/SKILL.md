---
name: security-audit
description: Security-review MeshCore code or design (crypto, identity, handshake, ACL, parsers, resource limits, dependencies) and produce ranked findings with negative tests. Use for any security-relevant change and before releases.
---
# Security audit
1. Scope the attack surface: which inputs come from peers? which keys are touched?
2. Walk `docs/security/review-checklist.md` item by item; cite file:line evidence.
3. Map findings to threats in `docs/security/threat-model.md` (add new threats there).
4. For each finding: severity (critical/high/medium/low), exploit sketch, fix, negative test.
5. Run `make security` and `make fuzz`; report actual results.
**Never** claim "secure"; state what was checked and what was not.
