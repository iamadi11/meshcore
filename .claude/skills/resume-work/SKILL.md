---
name: resume-work
description: Reconstruct MeshCore project state at the start of a session and pick up the next task. Use first in every new session or after context compaction.
---
# Resume work
**Procedure**
1. `make resume` — branch, recent commits, worktrees, CURRENT, NEXT, active blockers, phases.
2. If uncommitted changes exist, inspect `git diff --stat` and decide: finish, or stash with a note in SESSION_LOG. Never discard another agent's work.
3. `make context TASK="<NEXT task>" PATHS="<owned paths>"` and read only that pack plus files it points to.
4. Confirm the toolchain if anything failed last session: `make doctor`.
5. Proceed with `plan-task` → `implement-task`.

**Constraints:** do not re-read whole directories; do not re-plan finished phases.
**Done when:** you can state the task, its acceptance criteria and the verification command.
