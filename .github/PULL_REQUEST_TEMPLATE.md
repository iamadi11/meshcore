## Task
<!-- Task ID and one-line problem statement -->

## Changes
<!-- What changed and why. Link ADRs. -->

## Verification
<!-- Exact commands run and their results. "Not run" items must say why. -->
- [ ] `make verify`
- [ ] `make test-interop` (protocol/engine/net changes)
- [ ] `make security` (security-relevant changes)

## Checklist
- [ ] Tests added/updated (including negative tests for peer input)
- [ ] Spec + test vectors updated (wire/semantic changes) — both implementations pass
- [ ] Docs / ADR / `docs/agent-state/` updated
- [ ] No secrets, no `unsafe` outside `meshcore-ffi`, no weakened gates
- [ ] Independent review requested (implementer does not approve own PR)
