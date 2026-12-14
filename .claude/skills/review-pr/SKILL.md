---
name: review-pr
description: Independently review a MeshCore branch or PR diff against its task spec. Use for the INDEPENDENT REVIEW step; the implementer must not use it on their own work.
---
# Review a change
1. `git diff --stat dev...<branch>` then read the full diff of non-generated files.
2. Re-run tests named in the spec and `make verify` (or justify a subset).
3. Check: correctness vs acceptance criteria; determinism of replication logic; bounds on peer input; error handling; secrets; docs/ADR/state updates; test quality (would they fail if the code were wrong?).
4. Use `docs/security/review-checklist.md` when crypto/auth/parsing/net touched.
5. Output verdict APPROVE / REQUEST CHANGES; findings as `file:line — severity — issue — suggested fix`.
