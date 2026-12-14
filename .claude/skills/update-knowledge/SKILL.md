---
name: update-knowledge
description: Persist what was learned and done into MeshCore's repository memory (state files, ledger, lessons). Use at the end of every meaningful task.
---
# Update knowledge
1. `CURRENT.md`: replace (not append) the summary of the project state.
2. `NEXT.md`: exactly one executable task with acceptance + verification command.
3. `PHASES.md`, `BLOCKERS.md`: update statuses.
4. `SESSION_LOG.md`: one line `YYYY-MM-DD — what — evidence`.
5. `LEDGER.md`: one row (task, branch, commit, agent, files, tests, CI, review, merge).
6. `docs/engineering/lessons.md`: only non-obvious lessons — symptom, root cause, fix.
Keep entries short; no logs, no secrets.
