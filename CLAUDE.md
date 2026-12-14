# CLAUDE.md

@AGENTS.md

## Claude Code specifics

- Begin every session with the `resume-work` skill (or `make resume`). Do exactly the task in
  `docs/agent-state/NEXT.md` unless the user says otherwise.
- Specialist subagents live in `.claude/agents/`. Use the smallest useful set; delegate only
  bounded, independent work with a task spec from `docs/engineering/workflow.md#task-template`.
  Prefer read-only agents (`independent-reviewer`, `security-engineer`, `principal-architect`)
  for research and review. Max 3–4 concurrent implementers, each in its own worktree.
- Model routing: architecture, distributed-systems, security and hard debugging → strongest
  model; mechanical edits and docs → economical model (set in each agent's frontmatter).
- Skills in `.claude/skills/` load on demand; do not paste their content into prompts.
- Hooks in `.claude/hooks/` enforce git and secret safety deterministically. If a hook blocks
  you, fix the action; never disable the hook.
