---
name: create-adr
description: Record a MeshCore architectural decision as an ADR with context, options, decision and consequences. Use for any significant or hard-to-reverse choice.
---
# Create an ADR
1. Next number: `ls docs/decisions | tail -1`.
2. Copy `docs/decisions/template.md` to `docs/decisions/NNNN-<slug>.md`.
3. Fill: Context, Options (≥2, with honest trade-offs), Decision, Consequences, Status.
4. Add one line to `docs/agent-state/DECISIONS.md`.
5. If superseding, mark the old ADR "Superseded by NNNN" (do not delete).
