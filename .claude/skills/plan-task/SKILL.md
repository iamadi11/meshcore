---
name: plan-task
description: Turn a MeshCore goal into an executable task spec (problem, scope, owned files, acceptance, tests, security). Use before implementing anything larger than a one-file fix.
---
# Plan a task
Fill the template in `docs/engineering/workflow.md#task-template`. Rules:
- Search first: `grep -ri <keyword> docs/agent-state/DECISIONS.md docs/engineering/lessons.md`.
- Name exact files/modules owned; anything else is out of scope.
- Acceptance criteria must be checkable by a command (test name, script, curl, Playwright run).
- State security implications (peer input? keys? permissions?) — "none" must be justified.
- If the task changes the wire format → use `protocol-change`; if it changes architecture → `create-adr`.
- Split until each task fits one owner and one worktree. Coupled edits stay sequential.

**Done when:** spec is written into NEXT.md (single task) or handed to a specialist.
