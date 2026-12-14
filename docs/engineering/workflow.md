# Engineering workflow

## Lifecycle

DISCOVER → PLAN → DELEGATE → IMPLEMENT → VERIFY → INDEPENDENT REVIEW → INTEGRATE → UPDATE KNOWLEDGE → NEXT TASK

| Step | Who | Tooling |
|---|---|---|
| Discover | orchestrator | `make resume`, `make context`, `context-retrieval` skill |
| Plan | orchestrator / architect | `plan-task` skill, task template below |
| Delegate | orchestrator | `.claude/agents/*`, `scripts/worktree.sh new <branch>` |
| Implement | specialist | `implement-task` skill, owned files only |
| Verify | implementer, then orchestrator | `verify-change` skill, `make verify` |
| Review | `independent-reviewer` (never the implementer) | `review-pr` skill |
| Integrate | orchestrator | `git merge --no-ff` into `dev` after review; `scripts/worktree.sh conflicts` first |
| Update knowledge | orchestrator | `update-knowledge` skill |

## Task template

```
Task ID:        T-<phase>.<n>
Problem:        <what is wrong / missing>
Scope:          <what will change>
Out of scope:   <explicitly excluded>
Dependencies:   <tasks/ADRs that must exist first>
Owned files:    <paths; nobody else edits these during the task>
Acceptance:     <checkable criteria>
Required tests: <test names / commands>
Security:       <implications or "none because ...">
Outputs:        <code, docs, vectors, ADR>
```

## Parallelism rules

- Parallelise only tasks with disjoint owned files. Max 3–4 implementers.
- Each implementer works in its own worktree on its own branch from `dev`.
- Before integrating: `scripts/worktree.sh conflicts` must report no overlap.
- Research and review agents are read-only and need no worktree.
- Stop spawning agents when integration/coordination cost exceeds the benefit.

## Merge policy

Feature → `dev`: `make verify` green, independent review APPROVE, no unresolved critical findings,
docs/ADRs/state updated. `dev` → `main`: human release authorisation only.
