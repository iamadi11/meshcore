---
name: implement-task
description: Implement a planned MeshCore task in its own branch/worktree with tests first-class. Use after plan-task.
---
# Implement a task
1. Branch: `git switch -c feature/<slug> dev` (or `scripts/worktree.sh new feature/<slug>` for parallel work).
2. Write/extend tests alongside code: unit for invariants, integration for module interaction, negative tests for any peer-supplied input.
3. Iterate with the narrowest command: `cargo test -p <crate> <filter>`, `cd sdks/typescript && npm test`.
4. Keep diffs focused on owned files. No drive-by refactors.
5. `make fmt`, then `verify-change`.
6. Commit with an imperative subject and a body explaining *why*.

**Constraints:** no `unsafe` outside FFI; bounded buffers; no `unwrap` on peer input; no new deps without `dependency-evaluation`.
